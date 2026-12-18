'use strict'

const assert = require('node:assert/strict')

const { channel } = require('dc-polyfill')
const { after, afterEach, before, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

const { DD_MAJOR } = require('../../../../version')
const { INCOMPATIBLE_INITIALIZATION } = require('../../src/llmobs/constants/text')
const LLMObsTagger = require('../../src/llmobs/tagger')
const TextMapPropagator = require('../../src/opentracing/propagation/text_map')
const {
  PARENT_AGENT_NAME,
  PARENT_AGENT_SPAN_ID,
  PROPAGATED_TRACE_ID_KEY,
  SAMPLE_RATE,
  SAMPLING_DECISION,
  SESSION_ID,
  TRACE_ID,
} = require('../../src/llmobs/constants/tags')
const { getConfigFresh } = require('../helpers/config')
const { removeDestroyHandler } = require('./util')

const spanFinishCh = channel('dd-trace:span:finish')
const traceSampledCh = channel('dd-trace:trace:sampled')
const evalMetricAppendCh = channel('llmobs:eval-metric:append')
const flushCh = channel('llmobs:writers:flush')
const injectCh = channel('dd-trace:span:inject')
const incomingHttpRequestStartCh = channel('dd-trace:incomingHttpRequestStart')

describe('module', () => {
  let llmobsModule
  let store
  let logger

  let LLMObsSpanWriterSpy
  let LLMObsEvalMetricsWriterSpy
  let fetchAgentInfoStub
  let registerTelemetryFlusher
  let unregisterTelemetryFlusher
  let originalVercel
  let llmobsModuleProxyRequireMeta

  /** @type {import('sinon').SinonStub} */
  let startupLogStub

  function loadLlmobsModule () {
    llmobsModule = proxyquire('../../../dd-trace/src/llmobs', llmobsModuleProxyRequireMeta)
    removeDestroyHandler()
  }

  /** @param {import('../../src/config/config-base')} config */
  function enable (config) {
    llmobsModule.enable({ agent: {}, resource: {}, ...config })
  }

  function loadLlmobsModuleOnVercel () {
    process.env.VERCEL = '1'
    const loadServerless = proxyquire.noPreserveCache()
    llmobsModuleProxyRequireMeta['../serverless'] = loadServerless(
      '../../../dd-trace/src/serverless',
      {}
    )
    proxyquire.preserveCache()
    loadLlmobsModule()
  }

  /**
   * @param {Record<string, string>} carrier
   * @param {string} [propagatedTags]
   * @param {import('../../src/config/config-base')} [config]
   */
  function inject (carrier, propagatedTags, config = getConfigFresh()) {
    const propagator = new TextMapPropagator(config)
    const inboundCarrier = {
      'x-datadog-trace-id': '1234567890',
      'x-datadog-parent-id': '9876543210',
    }
    if (propagatedTags !== undefined) inboundCarrier['x-datadog-tags'] = propagatedTags

    const spanContext = propagator.extract(inboundCarrier)
    assert.ok(spanContext)
    propagator.inject(spanContext, carrier)
  }

  beforeEach(() => {
    originalVercel = process.env.VERCEL
    store = {}
    logger = { debug: sinon.stub() }

    LLMObsSpanWriterSpy = sinon.stub().returns({
      append: sinon.stub(),
      destroy: sinon.stub(),
      flush: sinon.stub(),
      setAgentless: sinon.stub(),
    })

    LLMObsEvalMetricsWriterSpy = sinon.stub().returns({
      destroy: sinon.stub(),
      append: sinon.stub(),
      flush: sinon.stub(),
      setAgentless: sinon.stub(),
    })

    fetchAgentInfoStub = sinon.stub()
    unregisterTelemetryFlusher = sinon.stub()
    registerTelemetryFlusher = sinon.stub().returns(unregisterTelemetryFlusher)

    llmobsModuleProxyRequireMeta = {
      './writers/spans': LLMObsSpanWriterSpy,
      './writers/evaluations': LLMObsEvalMetricsWriterSpy,
      '../flush': { registerTelemetryFlusher },
      '../log': logger,
      './storage': {
        storage: {
          getStore () {
            return store
          },
        },
      },
      './writers/util': proxyquire('../../../dd-trace/src/llmobs/writers/util', {
        '../../agent/info': {
          fetchAgentInfo: fetchAgentInfoStub,
        },
      }),
    }

    if (DD_MAJOR < 6) {
      startupLogStub = sinon.stub(console, 'error')
    } else {
      startupLogStub = sinon.stub()

      llmobsModuleProxyRequireMeta['../startup-log'] = {
        logGenericError: startupLogStub,
      }
    }

    loadLlmobsModule()
  })

  afterEach(() => {
    if (originalVercel === undefined) delete process.env.VERCEL
    else process.env.VERCEL = originalVercel
    sinon.restore()
    llmobsModule.disable()
  })

  after(() => {
    // get rid of mock stubs for writers
    delete require.cache[require.resolve('../../../dd-trace/src/llmobs')]
  })

  describe('inbound request tracking', () => {
    it('subscribes to incoming http requests only while enabled', () => {
      const before = incomingHttpRequestStartCh.hasSubscribers

      llmobsModule.enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })
      assert.strictEqual(incomingHttpRequestStartCh.hasSubscribers, true)

      llmobsModule.disable()
      assert.strictEqual(incomingHttpRequestStartCh.hasSubscribers, before)
    })
  })

  describe('handle llmobs info injection', () => {
    it('injects LLMObs info when there is a parent LLMObs span', () => {
      enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })
      store.span = {
        context () {
          return {
            toSpanId () {
              return 'parent-id'
            },
          }
        },
      }

      const carrier = {
        'x-datadog-tags': '',
      }
      inject(carrier)

      assert.strictEqual(carrier['x-datadog-tags'], '_dd.p.llmobs_parent_id=parent-id,_dd.p.llmobs_ml_app=test')
    })

    it('replaces the parent ID without an mlApp configured', () => {
      enable({ llmobs: { DD_LLMOBS_AGENTLESS_ENABLED: false } })
      store.span = {
        context () {
          return {
            toSpanId () {
              return 'new-parent-id'
            },
          }
        },
      }

      const carrier = {
        'x-datadog-tags': '_dd.p.llmobs_parent_id=old-parent-id',
      }
      inject(carrier)

      assert.strictEqual(carrier['x-datadog-tags'], '_dd.p.llmobs_parent_id=new-parent-id')
    })

    it('injects the sampling rate and decision from the parent LLMObs span', () => {
      enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })
      store.span = {
        context () {
          return {
            toSpanId () {
              return 'parent-id'
            },
          }
        },
      }
      LLMObsTagger.tagMap.set(store.span, {
        [SAMPLE_RATE]: '0.5',
        [SAMPLING_DECISION]: '0',
      })

      const carrier = {
        'x-datadog-tags': '',
      }
      inject(carrier)

      assert.strictEqual(
        carrier['x-datadog-tags'],
        '_dd.p.llmobs_parent_id=parent-id,_dd.p.llmobs_ml_app=test,_dd.p.llmobs_sr=0.5,_dd.p.llmobs_sd=0'
      )
    })

    it('injects the session_id from the parent LLMObs span', () => {
      enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })
      store.span = {
        context () {
          return {
            toSpanId () {
              return 'parent-id'
            },
          }
        },
      }
      LLMObsTagger.tagMap.set(store.span, {
        [SESSION_ID]: 'my-session',
      })

      const carrier = {
        'x-datadog-tags': '',
      }
      inject(carrier)

      assert.strictEqual(
        carrier['x-datadog-tags'],
        '_dd.p.llmobs_parent_id=parent-id,_dd.p.llmobs_ml_app=test,_dd.p.llmobs_sid=my-session'
      )
    })

    it('injects the session_id from the trace-level default when the active span carries none', () => {
      enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })
      store.span = {
        context () {
          return {
            toSpanId () {
              return 'parent-id'
            },
            _trace: { tags: { '_ml_obs.trace_session_id': 'trace-session' } },
          }
        },
      }

      const carrier = {
        'x-datadog-tags': '',
      }
      inject(carrier)

      assert.strictEqual(
        carrier['x-datadog-tags'],
        '_dd.p.llmobs_parent_id=parent-id,_dd.p.llmobs_ml_app=test,_dd.p.llmobs_sid=trace-session'
      )
    })

    it('does not propagate partial LLMObs attribution when the tracestate budget is exceeded', () => {
      const sessionId = 's'.repeat(200)
      enable({ llmobs: { DD_LLMOBS_ML_APP: 'upstream-app', DD_LLMOBS_AGENTLESS_ENABLED: false } })
      store.span = {
        context () {
          return { toSpanId () { return 'parent-id' } }
        },
      }
      LLMObsTagger.tagMap.set(store.span, { [SESSION_ID]: sessionId })

      const config = getConfigFresh({ tracePropagationStyle: { inject: ['datadog', 'tracecontext'] } })
      const carrier = {}
      inject(carrier, undefined, config)

      assert.doesNotMatch(carrier.tracestate ?? '', /(?:^|,)dd=/)
      assert.strictEqual(
        carrier['x-datadog-tags'],
        `_dd.p.llmobs_parent_id=parent-id,_dd.p.llmobs_ml_app=upstream-app,_dd.p.llmobs_sid=${sessionId}`
      )
    })

    it('converts the local LLMObs trace id to decimal for propagation', () => {
      enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })
      store.span = {
        context () {
          return {
            _trace: { tags: {} },
            toSpanId () { return 'parent-id' },
          }
        },
      }
      LLMObsTagger.tagMap.set(store.span, {
        [TRACE_ID]: '6a5f76e7000000001973227978d8110b',
      })

      const carrier = { 'x-datadog-tags': '' }
      inject(carrier)

      assert.strictEqual(
        carrier['x-datadog-tags'],
        // eslint-disable-next-line @stylistic/max-len
        '_dd.p.llmobs_parent_id=parent-id,_dd.p.llmobs_ml_app=test,_dd.p.llmobs_trace_id=141393847380800662846519802803680448779'
      )
    })

    it('forwards an extracted LLMObs trace id without reinterpreting it', () => {
      enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })
      const wireTraceId = '12345678901234567890123456789012'
      store.span = {
        context () {
          return {
            _trace: { tags: { [PROPAGATED_TRACE_ID_KEY]: wireTraceId } },
            toSpanId () { return 'parent-id' },
          }
        },
      }

      const carrier = { 'x-datadog-tags': '' }
      inject(carrier)

      assert.strictEqual(
        carrier['x-datadog-tags'],
        `_dd.p.llmobs_parent_id=parent-id,_dd.p.llmobs_ml_app=test,_dd.p.llmobs_trace_id=${wireTraceId}`
      )
    })

    it('does not inject LLMObs parent ID info when there is no parent LLMObs span', () => {
      enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })

      const carrier = {
        'x-datadog-tags': '',
      }
      inject(carrier)
      assert.strictEqual(carrier['x-datadog-tags'], '_dd.p.llmobs_ml_app=test')
    })

    it('does not inject LLMOBs info when there is no mlApp configured and no parent LLMObs span', () => {
      enable({ llmobs: { DD_LLMOBS_AGENTLESS_ENABLED: false } })

      const carrier = {
        'x-datadog-tags': '',
      }
      inject(carrier)
      assert.strictEqual(carrier['x-datadog-tags'], '')
    })

    it('does not produce a literal "undefined" prefix when carrier has no x-datadog-tags', () => {
      enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })

      const carrier = {}
      inject(carrier)

      assert.strictEqual(carrier['x-datadog-tags'], '_dd.p.llmobs_ml_app=test')
    })

    it('merges LLMObs tags with propagated trace tags before serialization', () => {
      enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })

      const carrier = {}
      inject(carrier, '_dd.p.tid=69fe014200000000,_dd.p.dm=-0')

      assert.strictEqual(
        carrier['x-datadog-tags'],
        '_dd.p.tid=69fe014200000000,_dd.p.dm=-0,_dd.p.llmobs_ml_app=test'
      )
    })

    it('does not duplicate _dd.p.llmobs_ml_app when already present in x-datadog-tags', () => {
      enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })

      const propagatedTags = [
        '_dd.p.tid=69fe014200000000',
        '_dd.p.dm=-0',
        '_dd.p.llmobs_ml_app=old-app',
        '_dd.p.llmobs_ml_app=older-app',
      ].join(',')
      const carrier = {}
      inject(carrier, propagatedTags)

      assert.strictEqual(
        carrier['x-datadog-tags'],
        '_dd.p.tid=69fe014200000000,_dd.p.dm=-0,_dd.p.llmobs_ml_app=test'
      )
    })

    it('preserves non-replaced LLMObs keys from upstream carrier', () => {
      enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })

      const propagatedTags = [
        '_dd.p.llmobs_sid=retained-session',
        '_dd.p.tid=69fe014200000000',
        '_dd.p.dm=-0',
      ].join(',')
      const carrier = {}
      inject(carrier, propagatedTags)

      assert.strictEqual(
        carrier['x-datadog-tags'],
        [
          '_dd.p.llmobs_sid=retained-session',
          '_dd.p.tid=69fe014200000000',
          '_dd.p.dm=-0',
          '_dd.p.llmobs_ml_app=test',
        ].join(',')
      )
    })

    it('preserves an LLMObs prefix inside another tag value', () => {
      enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })

      const propagatedTags = '_dd.p.other=value_dd.p.llmobs_inside,_dd.p.llmobs_ml_app=old-app'
      const carrier = {}
      inject(carrier, propagatedTags)

      assert.strictEqual(
        carrier['x-datadog-tags'],
        '_dd.p.other=value_dd.p.llmobs_inside,_dd.p.llmobs_ml_app=test'
      )
    })

    it('updates existing LLMObs tags in x-datadog-tags without duplicating keys', () => {
      enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })
      store.span = {
        context () {
          return {
            _trace: { tags: { [PROPAGATED_TRACE_ID_KEY]: '12345678901234567890123456789012' } },
            toSpanId () {
              return 'new-parent-id'
            },
          }
        },
      }
      LLMObsTagger.tagMap.set(store.span, {
        [PARENT_AGENT_NAME]: 'new-agent',
        [PARENT_AGENT_SPAN_ID]: 'new-agent-id',
        [SESSION_ID]: 'new-session',
        [SAMPLE_RATE]: '0.8',
        [SAMPLING_DECISION]: '1',
      })

      const propagatedTags = [
        '_dd.p.llmobs_parent_id=old-id',
        '_dd.p.tid=69fe014200000000',
        '_dd.p.llmobs_ml_app=old-app',
        '_dd.p.llmobs_sid=old-session',
        '_dd.p.llmobs_sr=0.1',
        '_dd.p.llmobs_sd=0',
        '_dd.p.llmobs_trace_id=old-trace-id',
        '_dd.p.llmobs_pagent_span_id=old-agent-id',
        '_dd.p.llmobs_pagent_name=old-agent',
      ].join(',')
      const carrier = {}
      inject(carrier, propagatedTags)

      assert.strictEqual(
        carrier['x-datadog-tags'],
        [
          '_dd.p.tid=69fe014200000000',
          '_dd.p.llmobs_parent_id=new-parent-id',
          '_dd.p.llmobs_ml_app=test',
          '_dd.p.llmobs_sid=new-session',
          '_dd.p.llmobs_sr=0.8',
          '_dd.p.llmobs_sd=1',
          '_dd.p.llmobs_trace_id=12345678901234567890123456789012',
          '_dd.p.llmobs_pagent_span_id=new-agent-id',
          '_dd.p.llmobs_pagent_name=new-agent',
        ].join(',')
      )
    })

    it('prevents duplicate tags through the full extraction -> standard propagation -> injection path (#9714)', () => {
      enable({ llmobs: { DD_LLMOBS_ML_APP: 'downstream-app', DD_LLMOBS_AGENTLESS_ENABLED: false } })

      const TextMapPropagator = require('../../src/opentracing/propagation/text_map')
      const config = getConfigFresh({ llmobs: { mlApp: 'downstream-app', agentlessEnabled: false } })
      const propagator = new TextMapPropagator(config)

      const inboundCarrier = {
        'x-datadog-trace-id': '1234567890',
        'x-datadog-parent-id': '9876543210',
        'x-datadog-tags': [
          '_dd.p.tid=69fe014200000000',
          '_dd.p.dm=-0',
          '_dd.p.llmobs_ml_app=upstream-app',
          '_dd.p.llmobs_sid=upstream-session',
        ].join(','),
      }

      const spanContext = propagator.extract(inboundCarrier)
      assert.ok(spanContext)
      assert.strictEqual(spanContext._trace.tags['_dd.p.llmobs_ml_app'], 'upstream-app')
      assert.strictEqual(spanContext._trace.tags['_dd.p.llmobs_sid'], 'upstream-session')

      const outboundCarrier = {}
      propagator.inject(spanContext, outboundCarrier)

      const tags = outboundCarrier['x-datadog-tags']
      assert.ok(tags)

      const mlAppEntries = tags.split(',').filter(entry => entry.startsWith('_dd.p.llmobs_ml_app='))
      assert.strictEqual(mlAppEntries.length, 1, `Expected exactly one _dd.p.llmobs_ml_app entry in: ${tags}`)
      assert.strictEqual(mlAppEntries[0], '_dd.p.llmobs_ml_app=downstream-app')

      const sidEntries = tags.split(',').filter(entry => entry.startsWith('_dd.p.llmobs_sid='))
      assert.strictEqual(sidEntries.length, 1, `Expected exactly one _dd.p.llmobs_sid entry in: ${tags}`)
      assert.strictEqual(sidEntries[0], '_dd.p.llmobs_sid=upstream-session')

      assert.ok(tags.includes('_dd.p.tid=69fe014200000000'))
      assert.ok(tags.includes('_dd.p.dm=-0'))
    })

    describe('with DD_TRACE_X_DATADOG_TAGS_MAX_LENGTH=0', () => {
      let config

      before(() => {
        process.env.DD_TRACE_X_DATADOG_TAGS_MAX_LENGTH = '0'
        config = getConfigFresh({ llmobs: { mlApp: 'test', agentlessEnabled: false } })
        delete process.env.DD_TRACE_X_DATADOG_TAGS_MAX_LENGTH
      })

      it('does not write x-datadog-tags', () => {
        enable(config)

        const carrier = {}
        inject(carrier, undefined, config)

        assert.ok(!('x-datadog-tags' in carrier))
      })
    })
  })

  describe('with agentlessEnabled set to `true`', () => {
    describe('when no api key is provided', () => {
      it('throws an error', () => {
        enable({
          llmobs: {
            DD_LLMOBS_AGENTLESS_ENABLED: true,
          },
          logging: { DD_TRACE_STARTUP_LOGS: true },
        })

        sinon.assert.calledWith(startupLogStub, INCOMPATIBLE_INITIALIZATION)
      })

      it('writes to stderr when startup logs are disabled', () => {
        const consoleError = DD_MAJOR < 6 ? startupLogStub : sinon.stub(console, 'error')

        enable({
          llmobs: {
            DD_LLMOBS_AGENTLESS_ENABLED: true,
          },
          logging: { DD_TRACE_STARTUP_LOGS: false },
        })

        sinon.assert.calledWith(consoleError, INCOMPATIBLE_INITIALIZATION)
      })
    })

    describe('when no site is provided', () => {
      it('throws an error', () => {
        enable({
          llmobs: { DD_LLMOBS_AGENTLESS_ENABLED: true, apiKey: 'test' },
          logging: { DD_TRACE_STARTUP_LOGS: true },
        })

        sinon.assert.calledWith(startupLogStub, INCOMPATIBLE_INITIALIZATION)
      })
    })

    describe('if an api key is provided', () => {
      it('configures agentless writers', () => {
        enable({
          llmobs: {
            DD_LLMOBS_AGENTLESS_ENABLED: true,
          },
          DD_API_KEY: 'test',
          agent: { DD_SITE: 'datadoghq.com' },
        })

        sinon.assert.calledWith(LLMObsSpanWriterSpy().setAgentless, true)
        sinon.assert.calledWith(LLMObsEvalMetricsWriterSpy().setAgentless, true)
      })
    })
  })

  describe('with agentlessEnabled set to `false`', () => {
    it('configures agent-proxy writers', () => {
      enable({
        llmobs: {
          DD_LLMOBS_AGENTLESS_ENABLED: false,
        },
      })

      sinon.assert.calledWith(LLMObsSpanWriterSpy().setAgentless, false)
      sinon.assert.calledWith(LLMObsEvalMetricsWriterSpy().setAgentless, false)
    })
  })

  describe('with agentlessEnabled set to undefined', () => {
    afterEach(() => {
      sinon.restore()
    })

    describe('when an agent is running', () => {
      describe('when the agent does not have the correct proxy endpoint', () => {
        beforeEach(() => {
          fetchAgentInfoStub.callsFake((url, cb) => {
            cb(null, {})
          })
        })

        describe('when no API key is provided', () => {
          it('throws an error', () => {
            enable({
              llmobs: { DD_LLMOBS_ML_APP: 'test', site: 'datadoghq.com' },
              logging: { DD_TRACE_STARTUP_LOGS: true },
            })

            sinon.assert.calledWith(startupLogStub, INCOMPATIBLE_INITIALIZATION)
          })
        })

        describe('when no site is provided', () => {
          it('throws an error', () => {
            enable({
              llmobs: { DD_LLMOBS_ML_APP: 'test', apiKey: 'test' },
              logging: { DD_TRACE_STARTUP_LOGS: true },
            })

            sinon.assert.calledWith(startupLogStub, INCOMPATIBLE_INITIALIZATION)
          })
        })

        it('configures the agentless writers', () => {
          enable({
            llmobs: {},
            DD_API_KEY: 'test',
            agent: { DD_SITE: 'datadoghq.com' },
          })

          sinon.assert.calledWith(LLMObsSpanWriterSpy().setAgentless, true)
          sinon.assert.calledWith(LLMObsEvalMetricsWriterSpy().setAgentless, true)
        })
      })

      describe('when the agent has the correct proxy endpoint', () => {
        beforeEach(() => {
          fetchAgentInfoStub.callsFake((url, cb) => {
            cb(null, { endpoints: ['/evp_proxy/v2/'] })
          })
        })

        it('configures the agent-proxy writers', () => {
          const config = { llmobs: { DD_LLMOBS_ML_APP: 'test' } }
          enable(config)

          sinon.assert.calledWith(LLMObsSpanWriterSpy().setAgentless, false)
          sinon.assert.calledWith(LLMObsEvalMetricsWriterSpy().setAgentless, false)
          sinon.assert.calledWithExactly(fetchAgentInfoStub, config.url, sinon.match.func, { keepProcessAlive: true })
        })
      })

      describe('when the agent lists full proxy paths (Lambda extension)', () => {
        beforeEach(() => {
          fetchAgentInfoStub.callsFake((url, cb) => {
            cb(null, { endpoints: ['/v0.4/traces', '/evp_proxy/v2/api/v2/llmobs'] })
          })
        })

        it('configures the agent-proxy writers', () => {
          enable({ llmobs: { DD_LLMOBS_ML_APP: 'test' } })

          sinon.assert.calledWith(LLMObsSpanWriterSpy().setAgentless, false)
          sinon.assert.calledWith(LLMObsEvalMetricsWriterSpy().setAgentless, false)
        })
      })

      describe('when the agent lists non-string endpoints', () => {
        beforeEach(() => {
          fetchAgentInfoStub.callsFake((url, cb) => {
            cb(null, { endpoints: [null, 42, '/evp_proxy/v2/api/v2/llmobs'] })
          })
        })

        it('skips them and configures the agent-proxy writers', () => {
          enable({ llmobs: { DD_LLMOBS_ML_APP: 'test' } })

          sinon.assert.calledWith(LLMObsSpanWriterSpy().setAgentless, false)
          sinon.assert.calledWith(LLMObsEvalMetricsWriterSpy().setAgentless, false)
        })
      })
    })

    describe('when no agent is running', () => {
      beforeEach(() => {
        fetchAgentInfoStub.callsFake((url, cb) => {
          cb(new Error('No agent running'))
        })
      })

      describe('when no API key is provided', () => {
        it('throws an error', () => {
          enable({
            llmobs: { DD_LLMOBS_ML_APP: 'test', site: 'datadoghq.com' },
            logging: { DD_TRACE_STARTUP_LOGS: true },
          })

          sinon.assert.calledWith(startupLogStub, INCOMPATIBLE_INITIALIZATION)
        })
      })

      describe('when no site is provided', () => {
        it('throws an error', () => {
          enable({ llmobs: {}, DD_API_KEY: 'test', logging: { DD_TRACE_STARTUP_LOGS: true } })

          sinon.assert.calledWith(startupLogStub, INCOMPATIBLE_INITIALIZATION)
        })
      })

      describe('when an API key is provided', () => {
        it('configures the agentless writers', () => {
          enable({ llmobs: {}, DD_API_KEY: 'test', agent: { DD_SITE: 'datadoghq.com' } })

          sinon.assert.calledWith(LLMObsSpanWriterSpy().setAgentless, true)
          sinon.assert.calledWith(LLMObsEvalMetricsWriterSpy().setAgentless, true)
        })
      })
    })
  })

  it('appends to the eval metric writer', () => {
    enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })

    const payload = {}

    evalMetricAppendCh.publish({ payload })

    sinon.assert.calledWith(LLMObsEvalMetricsWriterSpy().append, payload, undefined)
  })

  it('registers both LLMObs writers for lifecycle flushing', () => {
    loadLlmobsModuleOnVercel()
    enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })
    const done = sinon.spy()
    const spanWriter = LLMObsSpanWriterSpy.firstCall.returnValue
    const evalWriter = LLMObsEvalMetricsWriterSpy.firstCall.returnValue
    let flushSpan
    let flushEvaluation
    spanWriter.flush.callsFake(callback => { flushSpan = callback })
    evalWriter.flush.callsFake(callback => { flushEvaluation = callback })

    registerTelemetryFlusher.firstCall.args[0](done)

    sinon.assert.calledOnce(spanWriter.flush)
    sinon.assert.calledOnce(evalWriter.flush)
    flushSpan()
    sinon.assert.notCalled(done)
    flushEvaluation()
    sinon.assert.calledOnce(done)
  })

  it('continues flushing when one LLMObs writer throws', () => {
    loadLlmobsModuleOnVercel()
    enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })
    const done = sinon.spy()
    const spanWriter = LLMObsSpanWriterSpy.firstCall.returnValue
    const evalWriter = LLMObsEvalMetricsWriterSpy.firstCall.returnValue
    spanWriter.flush.throws(new Error('bad payload'))
    evalWriter.flush.callsFake(callback => callback())

    registerTelemetryFlusher.firstCall.args[0](done)

    sinon.assert.calledOnce(evalWriter.flush)
    sinon.assert.calledOnce(done)
  })

  it('routes APM trace decisions to the span processor', () => {
    llmobsModule.disable()
    const processor = {
      destroy: sinon.stub(),
      processPending: sinon.stub(),
      processTrace: sinon.stub(),
      setWriter: sinon.stub(),
    }
    llmobsModuleProxyRequireMeta['./span_processor'] = sinon.stub().returns(processor)
    loadLlmobsModule()
    enable({ llmobs: { DD_LLMOBS_ENABLED: true, DD_LLMOBS_AGENTLESS_ENABLED: false } })
    const decision = { spans: [], willExport: true }

    traceSampledCh.publish(decision)

    sinon.assert.calledOnceWithExactly(processor.processTrace, decision)
  })

  it('constructs the span processor before writers so pending events drain before writer shutdown', () => {
    llmobsModule.disable()
    const processor = {
      destroy: sinon.stub(),
      processPending: sinon.stub(),
      setWriter: sinon.stub(),
    }
    const LLMObsSpanProcessorSpy = sinon.stub().returns(processor)
    llmobsModuleProxyRequireMeta['./span_processor'] = LLMObsSpanProcessorSpy
    loadLlmobsModule()

    enable({ llmobs: { DD_LLMOBS_ENABLED: true, DD_LLMOBS_AGENTLESS_ENABLED: false } })

    sinon.assert.callOrder(LLMObsSpanProcessorSpy, LLMObsEvalMetricsWriterSpy, LLMObsSpanWriterSpy)
  })

  it('removes all subscribers when disabling', () => {
    enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })

    llmobsModule.disable()

    assert.strictEqual(injectCh.hasSubscribers, false)
    assert.strictEqual(evalMetricAppendCh.hasSubscribers, false)
    assert.strictEqual(spanFinishCh.hasSubscribers, false)
    assert.strictEqual(traceSampledCh.hasSubscribers, false)
    assert.strictEqual(flushCh.hasSubscribers, false)
    sinon.assert.calledOnce(unregisterTelemetryFlusher)
  })

  it('retains destroyed writers until every lifecycle flush completes', () => {
    loadLlmobsModuleOnVercel()
    const retiredUnregister = sinon.stub()
    registerTelemetryFlusher.onSecondCall().returns(retiredUnregister)
    enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })
    const spanWriter = LLMObsSpanWriterSpy.firstCall.returnValue
    const evalWriter = LLMObsEvalMetricsWriterSpy.firstCall.returnValue
    let completeSpan
    let completeEvaluation
    spanWriter.destroy.callsFake(done => { completeSpan = done })
    evalWriter.destroy.callsFake(done => { completeEvaluation = done })

    llmobsModule.disable()

    sinon.assert.calledTwice(registerTelemetryFlusher)
    sinon.assert.notCalled(retiredUnregister)
    completeSpan()
    sinon.assert.notCalled(retiredUnregister)
    completeEvaluation()
    sinon.assert.calledOnce(retiredUnregister)
  })

  it('retires reinitialized writers until their destroy callbacks complete', () => {
    loadLlmobsModuleOnVercel()
    const initialUnregister = sinon.stub()
    const retiredUnregister = sinon.stub()
    const replacementUnregister = sinon.stub()
    registerTelemetryFlusher.onCall(0).returns(initialUnregister)
    registerTelemetryFlusher.onCall(1).returns(retiredUnregister)
    registerTelemetryFlusher.onCall(2).returns(replacementUnregister)
    enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })
    const spanWriter = LLMObsSpanWriterSpy.firstCall.returnValue
    const evalWriter = LLMObsEvalMetricsWriterSpy.firstCall.returnValue
    let destroySpan
    let destroyEvaluation
    spanWriter.destroy.callsFake(done => { destroySpan = done })
    evalWriter.destroy.callsFake(done => { destroyEvaluation = done })

    enable({ llmobs: { DD_LLMOBS_ML_APP: 'test', DD_LLMOBS_AGENTLESS_ENABLED: false } })

    sinon.assert.calledOnce(initialUnregister)
    sinon.assert.calledThrice(registerTelemetryFlusher)
    sinon.assert.notCalled(retiredUnregister)
    spanWriter.flush.callsFake(done => done())
    evalWriter.flush.callsFake(done => done())
    const done = sinon.spy()
    registerTelemetryFlusher.secondCall.args[0](done)
    sinon.assert.calledOnce(spanWriter.flush)
    sinon.assert.calledOnce(evalWriter.flush)
    sinon.assert.calledOnce(done)
    destroySpan()
    sinon.assert.notCalled(retiredUnregister)
    destroyEvaluation()
    sinon.assert.calledOnce(retiredUnregister)
  })

  it('completes transport selection for writers retired during initialization', () => {
    loadLlmobsModuleOnVercel()
    enable({ llmobs: { DD_LLMOBS_ML_APP: 'test' } })
    const spanWriter = LLMObsSpanWriterSpy.firstCall.returnValue
    const evalWriter = LLMObsEvalMetricsWriterSpy.firstCall.returnValue

    llmobsModule.disable()
    fetchAgentInfoStub.firstCall.args[1](null, { endpoints: ['/evp_proxy/v2/'] })

    sinon.assert.calledWith(spanWriter.setAgentless, false)
    sinon.assert.calledWith(evalWriter.setAgentless, false)
  })
})
