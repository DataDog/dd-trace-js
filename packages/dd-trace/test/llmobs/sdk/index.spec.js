'use strict'

const assert = require('node:assert/strict')
const { inspect } = require('node:util')

const { after, afterEach, before, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')
const { channel } = require('dc-polyfill')

const { Dataset, DatasetRecord } = require('../../../src/llmobs/experiments/dataset')
const { Experiment } = require('../../../src/llmobs/experiments/experiment')
const LLMObsSpanProcessor = require('../../../src/llmobs/span_processor')
const LLMObsTagger = require('../../../src/llmobs/tagger')
const LLMObsEvalMetricsWriter = require('../../../src/llmobs/writers/evaluations')
const LLMObsSpanWriter = require('../../../src/llmobs/writers/spans')
const logger = require('../../../src/log')
const agent = require('../../plugins/agent')
const { getConfigFresh } = require('../../helpers/config')
const tracerVersion = require('../../../../../package.json').version
const { removeDestroyHandler } = require('../util')
const { assertObjectContains } = require('../../../../../integration-tests/helpers')

function experimentClient () {
  return {
    appBase: 'https://app.datadoghq.com',
    projectName: 'default-project',
    ensureProjectId: sinon.stub().resolves('proj'),
    createExperiment: sinon.stub().resolves({ experimentId: 'exp' }),
    postExperimentEvents: sinon.stub().resolves(),
    updateExperiment: sinon.stub().resolves(),
  }
}

function getRuntimeConfig (options) {
  return getConfigFresh(options, {
    'dc-polyfill': {
      channel: name => name === 'datadog:config:update' ? { publish () {} } : channel(name),
    },
  })
}

describe('sdk', () => {
  let LLMObsSDK
  let llmobs
  let llmobsModule
  let llmobsLifecycle
  let tracer
  let clock

  before(async () => {
    tracer = await agent.load(null, [], {
      service: 'service',
      llmobs: { mlApp: 'mlApp', agentlessEnabled: false },
    })
    llmobs = tracer.llmobs

    llmobsModule = require('../../../../dd-trace/src/llmobs')

    // spy on properties
    sinon.spy(LLMObsSpanProcessor.prototype, 'process')
    sinon.spy(LLMObsSpanProcessor.prototype, 'format')
    sinon.spy(tracer._tracer._processor, 'process')
    sinon.stub(tracer._tracer, 'flushAll')

    // stub writer functionality
    sinon.stub(LLMObsEvalMetricsWriter.prototype, 'append')
    sinon.stub(LLMObsEvalMetricsWriter.prototype, 'flush')
    sinon.stub(LLMObsSpanWriter.prototype, 'append')
    sinon.stub(LLMObsSpanWriter.prototype, 'flush')

    LLMObsSDK = require('../../../src/llmobs/sdk')

    // remove max listener warnings, we don't care about the writer anyways
    removeDestroyHandler()

    clock = sinon.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })
  })

  beforeEach(() => {
    llmobsLifecycle = { enable: sinon.spy(), disable: sinon.spy() }
  })

  afterEach(() => {
    LLMObsSpanProcessor.prototype.process.resetHistory()
    LLMObsSpanProcessor.prototype.format.resetHistory()
    tracer._tracer._processor.process.resetHistory()
    tracer._tracer.flushAll.resetHistory()

    LLMObsEvalMetricsWriter.prototype.append.resetHistory()
    LLMObsEvalMetricsWriter.prototype.flush.reset()

    LLMObsSpanWriter.prototype.append.resetHistory()
    LLMObsSpanWriter.prototype.flush.reset()

    removeDestroyHandler()
  })

  after(async () => {
    sinon.restore()
    llmobsModule.disable()
    await agent.close()
  })

  it('retains the registered processor when the Agent URL changes', () => {
    const processor = sinon.stub().returns(null)
    llmobs.registerProcessor(processor)
    try {
      const before = llmobs.trace({ kind: 'workflow', name: 'before-update' }, span => span)
      tracer.setUrl(`http://127.0.0.1:${agent.port}`)
      const after = llmobs.trace({ kind: 'workflow', name: 'after-update' }, span => span)

      assert.strictEqual(before.meta_struct?._llmobs, undefined)
      assert.strictEqual(after.meta_struct?._llmobs, undefined)
      sinon.assert.notCalled(LLMObsSpanWriter.prototype.append)
      sinon.assert.calledTwice(processor)
    } finally {
      llmobs.deregisterProcessor()
    }
  })

  describe('enabled', () => {
    for (const [value, label] of [
      [true, 'enabled'],
      [false, 'disabled'],
    ]) {
      it(`returns ${value} when llmobs is ${label}`, () => {
        const enabledOrDisabledLLMObs = new LLMObsSDK(null, llmobsLifecycle, { llmobs: { DD_LLMOBS_ENABLED: value } })

        assert.strictEqual(enabledOrDisabledLLMObs.enabled, value)
      })
    }
  })

  describe('experiments', () => {
    it('exposes dataset operations only through the experiments facade', () => {
      assert.strictEqual(typeof llmobs.experiments.createDataset, 'function')
      assert.strictEqual(typeof llmobs.experiments.pullDataset, 'function')
    })

    it('exposes evaluator primitives only through the experiments facade', () => {
      const experiments = llmobs.experiments
      for (const name of [
        'BaseEvaluator',
        'BaseSummaryEvaluator',
        'EvaluatorContext',
        'SummaryEvaluatorContext',
        'EvaluatorResult',
        'MultiEvaluatorResult',
        'RemoteEvaluator',
        'RemoteEvaluatorError',
      ]) {
        assert.strictEqual(llmobs[name], undefined)
        assert.strictEqual(typeof experiments[name], 'function')
      }
    })

    it('includes expected output on experiment span events', async () => {
      const client = experimentClient()
      const expectedOutput = { answer: '4' }
      const dataset = Dataset.fromExisting(client, 'demo', '', 'ds', 'proj', [
        new DatasetRecord({ question: '2+2' }, expectedOutput, {}, 'record-1'),
      ], 1, 1)

      await new Experiment(client, {
        name: 'expected-output',
        dataset,
        task: () => ({ answer: '4' }),
      }, llmobs).run()

      sinon.assert.calledOnce(LLMObsSpanProcessor.prototype.process)
      const event = LLMObsSpanProcessor.prototype.process.firstCall.firstArg.meta_struct._llmobs
      assert.deepStrictEqual(event.meta.expected_output, expectedOutput)
    })

    it('uses the expected output returned by the user span processor', async () => {
      const client = experimentClient()
      const expectedOutput = { answer: 'sensitive' }
      const redactedExpectedOutput = { answer: 'REDACTED' }
      const dataset = Dataset.fromExisting(client, 'demo', '', 'ds', 'proj', [
        new DatasetRecord({ question: '2+2' }, expectedOutput, {}, 'record-1'),
      ], 1, 1)
      let processedExpectedOutput

      llmobs.registerProcessor(span => {
        processedExpectedOutput = span.expectedOutput
        span.expectedOutput = redactedExpectedOutput
        return span
      })
      try {
        await new Experiment(client, {
          name: 'redacted-expected-output',
          dataset,
          task: () => ({ answer: '4' }),
        }, llmobs).run()
      } finally {
        llmobs.deregisterProcessor()
      }

      assert.deepStrictEqual(processedExpectedOutput, expectedOutput)
      sinon.assert.calledOnce(LLMObsSpanProcessor.prototype.process)
      const event = LLMObsSpanProcessor.prototype.process.firstCall.firstArg.meta_struct._llmobs
      assert.deepStrictEqual(event.meta.expected_output, redactedExpectedOutput)
    })

    for (const [description, removeExpectedOutput] of [
      ['deletes expected output', span => { delete span.expectedOutput }],
      ['sets expected output to undefined', span => { span.expectedOutput = undefined }],
    ]) {
      it(`lets the user span processor remove all experiment I/O when it ${description}`, async () => {
        const client = experimentClient()
        const dataset = Dataset.fromExisting(client, 'demo', '', 'ds', 'proj', [
          new DatasetRecord({ question: 'sensitive' }, { answer: 'sensitive' }, {}, 'record-1'),
        ], 1, 1)

        llmobs.registerProcessor(span => {
          span.input = []
          span.output = []
          removeExpectedOutput(span)
          return span
        })
        try {
          await new Experiment(client, {
            name: 'removed-experiment-io',
            dataset,
            task: () => ({ answer: 'sensitive' }),
          }, llmobs).run()
        } finally {
          llmobs.deregisterProcessor()
        }

        sinon.assert.calledOnce(LLMObsSpanProcessor.prototype.process)
        const event = LLMObsSpanProcessor.prototype.process.firstCall.firstArg.meta_struct._llmobs
        assert.deepStrictEqual(event.meta.input, {})
        assert.deepStrictEqual(event.meta.output, {})
        assert.strictEqual(Object.hasOwn(event.meta, 'expected_output'), false)
      })
    }

    it('includes expected output when the experiment task fails', async () => {
      const client = experimentClient()
      const expectedOutput = { answer: '4' }
      const dataset = Dataset.fromExisting(client, 'demo', '', 'ds', 'proj', [
        new DatasetRecord({ question: '2+2' }, expectedOutput, {}, 'record-1'),
      ], 1, 1)

      await new Experiment(client, {
        name: 'expected-output-error',
        dataset,
        task: () => { throw new Error('task failed') },
      }, llmobs).run()

      sinon.assert.calledOnce(LLMObsSpanProcessor.prototype.process)
      const event = LLMObsSpanProcessor.prototype.process.firstCall.firstArg.meta_struct._llmobs
      assert.strictEqual(event.meta.error.message, 'task failed')
      assert.strictEqual(event.meta.error.type, 'Error')
      assert.deepStrictEqual(event.meta.expected_output, expectedOutput)
    })

    it('preserves falsy expected outputs on experiment span events', async () => {
      const client = experimentClient()
      const expectedOutputs = [false, 0, '', null]
      const records = expectedOutputs.map((expectedOutput, index) =>
        new DatasetRecord(index, expectedOutput, {}, `record-${index}`)
      )
      const dataset = Dataset.fromExisting(client, 'demo', '', 'ds', 'proj', records, 1, 1)

      await new Experiment(client, {
        name: 'falsy-expected-outputs',
        dataset,
        task: input => input,
      }, llmobs).run({ concurrency: 1 })

      sinon.assert.callCount(LLMObsSpanProcessor.prototype.process, expectedOutputs.length)
      assert.deepStrictEqual(
        LLMObsSpanProcessor.prototype.process.getCalls().map(
          call => call.firstArg.meta_struct._llmobs.meta.expected_output
        ),
        expectedOutputs
      )
    })
  })

  describe('enable', () => {
    it('enables llmobs if it is disabled', () => {
      const config = getRuntimeConfig({})

      // do not fully enable a disabled llmobs
      const disabledLLMObs = new LLMObsSDK(tracer._tracer, llmobsLifecycle, config)

      disabledLLMObs.enable({
        mlApp: 'mlApp',
      })

      assert.strictEqual(disabledLLMObs.enabled, true)
      assert.strictEqual(disabledLLMObs._config.llmobs.DD_LLMOBS_ML_APP, 'mlApp')
      assert.strictEqual(disabledLLMObs._config.llmobs.DD_LLMOBS_AGENTLESS_ENABLED, undefined)

      assert.strictEqual(config.getOrigin('llmobs.DD_LLMOBS_ENABLED'), 'code')
      sinon.assert.calledOnceWithExactly(llmobsLifecycle.enable, config)

      disabledLLMObs.disable() // unsubscribe
    })

    it('recreates experiments after enabling llmobs', () => {
      const config = getRuntimeConfig({})
      config.DD_API_KEY = 'api-key'
      config.DD_APP_KEY = 'app-key'
      config.service = 'service'

      const disabledLLMObs = new LLMObsSDK(tracer._tracer, llmobsLifecycle, config)

      assert.strictEqual(disabledLLMObs.experiments.createDataset('d').name(), 'd')

      disabledLLMObs.enable({
        mlApp: 'mlApp',
      })

      assert.strictEqual(typeof disabledLLMObs.experiments.createDataset('d').addRecord, 'function')

      disabledLLMObs.disable() // unsubscribe
    })

    it('does not enable llmobs if it is already enabled', () => {
      sinon.spy(llmobs._config, 'setProgrammaticConfig')
      llmobs.enable({})

      assert.strictEqual(llmobs.enabled, true)
      sinon.assert.notCalled(llmobs._config.setProgrammaticConfig)
      llmobs._config.setProgrammaticConfig.restore()
    })

    it('does not enable llmobs if env var conflicts', () => {
      const config = getRuntimeConfig({})

      // do not fully enable a disabled llmobs
      const disabledLLMObs = new LLMObsSDK(tracer._tracer, llmobsLifecycle, config)
      process.env.DD_LLMOBS_ENABLED = 'false'

      disabledLLMObs.enable({})

      assert.strictEqual(disabledLLMObs.enabled, false)
      delete process.env.DD_LLMOBS_ENABLED
      disabledLLMObs.disable() // unsubscribe
    })

    it('defers starting writers until tracing is enabled', () => {
      const config = getRuntimeConfig({})
      config.setRemoteConfig({ DD_TRACE_ENABLED: 'false' })
      const disabledLLMObs = new LLMObsSDK(tracer._tracer, llmobsLifecycle, config)

      disabledLLMObs.enable({ mlApp: 'mlApp' })

      assert.strictEqual(disabledLLMObs.enabled, true)
      sinon.assert.notCalled(llmobsLifecycle.enable)
    })
  })

  describe('disable', () => {
    it('disables llmobs if it is enabled', () => {
      const config = getRuntimeConfig({
        llmobs: {
          agentlessEnabled: false,
        },
      })

      const enabledLLMObs = new LLMObsSDK(tracer._tracer, llmobsLifecycle, config)

      assert.strictEqual(enabledLLMObs.enabled, true)
      enabledLLMObs.disable()

      assert.strictEqual(enabledLLMObs.enabled, false)
      assert.strictEqual(config.getOrigin('llmobs.DD_LLMOBS_ENABLED'), 'code')
      sinon.assert.calledOnce(llmobsLifecycle.disable)
    })

    it('recreates experiments after disabling llmobs', () => {
      const config = getRuntimeConfig({
        llmobs: {
          agentlessEnabled: false,
          mlApp: 'mlApp',
        },
      })
      config.DD_API_KEY = 'api-key'
      config.DD_APP_KEY = 'app-key'
      config.service = 'service'

      const enabledLLMObs = new LLMObsSDK(tracer._tracer, llmobsLifecycle, config)

      assert.strictEqual(typeof enabledLLMObs.experiments.createDataset('d').addRecord, 'function')

      enabledLLMObs.disable()

      assert.strictEqual(enabledLLMObs.experiments.createDataset('d').name(), 'd')
      assert.strictEqual(config.getOrigin('llmobs.DD_LLMOBS_ENABLED'), 'code')
    })

    it('does not disable llmobs if it is already disabled', () => {
      // do not fully enable a disabled llmobs
      const disabledLLMObs = new LLMObsSDK(null, llmobsLifecycle, { llmobs: { DD_LLMOBS_ENABLED: false } })
      disabledLLMObs._config.setProgrammaticConfig = sinon.spy()

      disabledLLMObs.disable()

      assert.strictEqual(disabledLLMObs.enabled, false)
      sinon.assert.notCalled(disabledLLMObs._config.setProgrammaticConfig)
    })
  })

  describe('tracing', () => {
    describe('trace', () => {
      describe('tracing behavior', () => {
        it('starts a span if llmobs is disabled but does not process it in the LLMObs span processor', () => {
          tracer._tracer._config.llmobs.DD_LLMOBS_ENABLED = false

          llmobs.trace({ kind: 'workflow', name: 'myWorkflow' }, (span, cb) => {
            const tag = LLMObsTagger.tagMap.get(span)
            assert.ok(tag == null, `Expected no LLMObs tag for span, got ${inspect(tag)}`)
            span.setTag('k', 'v')
            cb()
          })

          sinon.assert.called(llmobs._tracer._processor.process)
          sinon.assert.notCalled(LLMObsSpanProcessor.prototype.format)

          tracer._tracer._config.llmobs.DD_LLMOBS_ENABLED = true
        })

        it('throws if the kind is invalid', () => {
          assert.throws(() => llmobs.trace({ kind: 'invalid' }, () => {}))

          sinon.assert.notCalled(llmobs._tracer._processor.process)
          sinon.assert.notCalled(LLMObsSpanProcessor.prototype.format)
        })

        // TODO: need span kind optional for this
        it.skip('throws if no name is provided', () => {
          assert.throws(() => llmobs.trace({ kind: 'workflow' }, () => {}))

          sinon.assert.notCalled(llmobs._tracer._processor.process)
          sinon.assert.notCalled(LLMObsSpanProcessor.prototype.format)
        })

        it('traces a block', () => {
          let span

          llmobs.trace({ kind: 'workflow' }, _span => {
            span = _span
            sinon.spy(span, 'finish')
          })

          sinon.assert.called(span.finish)
        })

        it('traces a block with a callback', () => {
          let span
          let done

          llmobs.trace({ kind: 'workflow' }, (_span, _done) => {
            span = _span
            sinon.spy(span, 'finish')
            done = _done
          })

          sinon.assert.notCalled(span.finish)

          done()

          sinon.assert.called(span.finish)
        })

        it('traces a promise', done => {
          const deferred = {}
          const promise = new Promise(resolve => {
            deferred.resolve = resolve
          })

          let span

          llmobs
            .trace({ kind: 'workflow' }, _span => {
              span = _span
              sinon.spy(span, 'finish')
              return promise
            })
            .then(() => {
              sinon.assert.called(span.finish)
              done()
            })
            .catch(done)

          sinon.assert.notCalled(span.finish)

          deferred.resolve()
        })
      })

      describe('parentage', () => {
        it('starts a span with a distinct trace id', () => {
          llmobs.trace({ kind: 'workflow', name: 'test' }, span => {
            const traceId = LLMObsTagger.tagMap.get(span)['_ml_obs.trace_id']
            assert.ok(traceId)
            assert.notStrictEqual(traceId, span.context().toTraceId(true))
          })
        })

        it('sets span parentage correctly', () => {
          llmobs.trace({ kind: 'workflow', name: 'test' }, outerLLMSpan => {
            llmobs.trace({ kind: 'task', name: 'test' }, innerLLMSpan => {
              assert.strictEqual(
                LLMObsTagger.tagMap.get(innerLLMSpan)['_ml_obs.llmobs_parent_id'],
                outerLLMSpan.context().toSpanId()
              )

              assert.equal(
                LLMObsTagger.tagMap.get(innerLLMSpan)['_ml_obs.trace_id'],
                LLMObsTagger.tagMap.get(outerLLMSpan)['_ml_obs.trace_id']
              )
            })
          })
        })

        it('maintains llmobs parentage separately from apm spans', () => {
          llmobs.trace({ kind: 'workflow', name: 'outer-llm' }, outerLLMSpan => {
            assert.strictEqual(llmobs._active(), outerLLMSpan)
            tracer.trace('apmSpan', apmSpan => {
              assert.strictEqual(llmobs._active(), outerLLMSpan)
              llmobs.trace({ kind: 'workflow', name: 'inner-llm' }, innerLLMSpan => {
                assert.strictEqual(llmobs._active(), innerLLMSpan)

                // llmobs span linkage
                assert.strictEqual(
                  LLMObsTagger.tagMap.get(innerLLMSpan)['_ml_obs.llmobs_parent_id'],
                  outerLLMSpan.context().toSpanId()
                )

                // apm span linkage
                assert.strictEqual(innerLLMSpan.context()._parentId.toString(10), apmSpan.context().toSpanId())
                assert.strictEqual(apmSpan.context()._parentId.toString(10), outerLLMSpan.context().toSpanId())
              })
            })
          })
        })

        it('starts different traces for llmobs spans as child spans of an apm root span', () => {
          let apmTraceId, traceId1, traceId2
          tracer.trace('apmRootSpan', apmRootSpan => {
            apmTraceId = apmRootSpan.context().toTraceId(true)
            llmobs.trace({ kind: 'workflow' }, llmobsSpan1 => {
              traceId1 = LLMObsTagger.tagMap.get(llmobsSpan1)['_ml_obs.trace_id']
            })

            llmobs.trace({ kind: 'workflow' }, llmobsSpan2 => {
              traceId2 = LLMObsTagger.tagMap.get(llmobsSpan2)['_ml_obs.trace_id']
            })
          })

          assert.notStrictEqual(traceId1, traceId2)
          assert.notStrictEqual(traceId1, apmTraceId)
          assert.notStrictEqual(traceId2, apmTraceId)
        })

        it('maintains the llmobs parentage when error callbacks are used', () => {
          llmobs.trace({ kind: 'workflow' }, outer => {
            llmobs.trace({ kind: 'task' }, (inner, cb) => {
              assert.strictEqual(llmobs._active(), inner)
              assert.strictEqual(LLMObsTagger.tagMap.get(inner)['_ml_obs.llmobs_parent_id'], outer.context().toSpanId())
              cb() // finish the span
            })

            assert.strictEqual(llmobs._active(), outer)

            llmobs.trace({ kind: 'task' }, (inner) => {
              assert.strictEqual(llmobs._active(), inner)
              assert.strictEqual(LLMObsTagger.tagMap.get(inner)['_ml_obs.llmobs_parent_id'], outer.context().toSpanId())
            })
          })
        })
      })

      it('passes the options to the tagger correctly', () => {
        let span
        llmobs.trace({
          kind: 'workflow',
          name: 'test',
          mlApp: 'override',
          sessionId: 'sessionId',
          modelName: 'modelName',
          modelProvider: 'modelProvider',
        }, (_span) => {
          span = _span
        })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'workflow',
          '_ml_obs.meta.ml_app': 'override',
          '_ml_obs.meta.model_name': 'modelName',
          '_ml_obs.meta.model_provider': 'modelProvider',
          '_ml_obs.session_id': 'sessionId',
          '_ml_obs.llmobs_parent_id': 'undefined',
        })
      })

      describe('bridge tags for otel correlation', () => {
        it('writes llmobs_trace_id and llmobs_parent_id to _trace.tags on first sdk activate', () => {
          llmobs.trace({ kind: 'workflow', name: 'wf' }, span => {
            const traceTags = span.context()._trace.tags
            const llmobsTraceId = LLMObsTagger.tagMap.get(span)['_ml_obs.trace_id']

            assert.strictEqual(traceTags.llmobs_trace_id, llmobsTraceId)
          })
        })

        it('does not overwrite bridge tags on nested sdk activates', () => {
          llmobs.trace({ kind: 'workflow', name: 'outer' }, outer => {
            const outerTraceId = outer.context()._trace.tags.llmobs_trace_id
            const outerParentId = outer.context()._trace.tags.llmobs_parent_id

            llmobs.trace({ kind: 'task', name: 'inner' }, inner => {
              assert.strictEqual(inner.context()._trace.tags.llmobs_trace_id, outerTraceId)
              assert.strictEqual(inner.context()._trace.tags.llmobs_parent_id, outerParentId)
              // sanity: the inner sdk span is NOT the bridge parent
              assert.notStrictEqual(outerParentId, inner.context().toSpanId())
            })
          })
        })

        it('does not overwrite bridge tags on sibling workflows under the same apm root', () => {
          tracer.trace('apmRoot', () => {
            let firstTraceId, firstParentId
            llmobs.trace({ kind: 'workflow', name: 'first' }, span => {
              firstTraceId = span.context()._trace.tags.llmobs_trace_id
              firstParentId = span.context()._trace.tags.llmobs_parent_id
            })
            llmobs.trace({ kind: 'workflow', name: 'second' }, span => {
              // sibling workflow keeps the first workflow's bridge tags
              assert.strictEqual(span.context()._trace.tags.llmobs_trace_id, firstTraceId)
              assert.strictEqual(span.context()._trace.tags.llmobs_parent_id, firstParentId)
            })
          })
        })

        it('writes bridge tags only when an llmobs span starts (not on plain apm spans)', () => {
          tracer.trace('plainApm', span => {
            assert.strictEqual(span.context()._trace.tags.llmobs_trace_id, undefined)
            assert.strictEqual(span.context()._trace.tags.llmobs_parent_id, undefined)
          })
        })

        it('writes the trace id as a 32-char hex string', () => {
          llmobs.trace({ kind: 'workflow', name: 'wf' }, span => {
            const traceId = span.context()._trace.tags.llmobs_trace_id
            assert.match(traceId, /^[0-9a-f]{32}$/)
          })
        })
      })
    })

    describe('wrap', () => {
      describe('tracing behavior', () => {
        it('starts a span if llmobs is disabled but does not process it in the LLMObs span processor', () => {
          tracer._tracer._config.llmobs.DD_LLMOBS_ENABLED = false

          const fn = llmobs.wrap({ kind: 'workflow' }, (a) => {
            assert.strictEqual(a, 1)
            const tag = LLMObsTagger.tagMap.get(llmobs._active())
            assert.ok(tag == null, `Expected no LLMObs tag for active span, got ${inspect(tag)}`)
          })

          fn(1)

          sinon.assert.called(llmobs._tracer._processor.process)
          sinon.assert.notCalled(LLMObsSpanProcessor.prototype.format)

          tracer._tracer._config.llmobs.DD_LLMOBS_ENABLED = true
        })

        it('throws if the kind is invalid', () => {
          assert.throws(() => llmobs.wrap({ kind: 'invalid' }, () => {}))
        })

        it('wraps a function', () => {
          let span
          const fn = llmobs.wrap({ kind: 'workflow' }, () => {
            span = tracer.scope().active()
            sinon.spy(span, 'finish')
          })

          fn()

          sinon.assert.called(span.finish)
        })

        it('wraps a function with a callback', () => {
          let span
          let next

          const fn = llmobs.wrap({ kind: 'workflow' }, (_next) => {
            span = tracer.scope().active()
            sinon.spy(span, 'finish')
            next = _next
          })

          fn(() => {})

          sinon.assert.notCalled(span.finish)

          next()

          sinon.assert.called(span.finish)
        })

        it('does not auto-annotate llm spans', () => {
          let span
          function myLLM (input) {
            span = llmobs._active()
            return ''
          }

          const wrappedMyLLM = llmobs.wrap({ kind: 'llm' }, myLLM)

          wrappedMyLLM('input')

          assertObjectContains(LLMObsTagger.tagMap.get(span), {
            '_ml_obs.sample_rate': '1',
            '_ml_obs.sampling_decision': '1',
            '_ml_obs.meta.span.kind': 'llm',
            '_ml_obs.meta.ml_app': 'mlApp',
            '_ml_obs.llmobs_parent_id': 'undefined',
          })
        })

        it('does not auto-annotate embedding spans input', () => {
          let span
          function myEmbedding (input) {
            span = llmobs._active()
            return 'output'
          }

          const wrappedMyEmbedding = llmobs.wrap({ kind: 'embedding' }, myEmbedding)

          wrappedMyEmbedding('input')

          assertObjectContains(LLMObsTagger.tagMap.get(span), {
            '_ml_obs.sample_rate': '1',
            '_ml_obs.sampling_decision': '1',
            '_ml_obs.meta.span.kind': 'embedding',
            '_ml_obs.meta.ml_app': 'mlApp',
            '_ml_obs.llmobs_parent_id': 'undefined',
            '_ml_obs.meta.output.value': 'output',
          })
        })

        it('does not auto-annotate retrieval spans output', () => {
          let span
          function myRetrieval (input) {
            span = llmobs._active()
            return 'output'
          }

          const wrappedMyRetrieval = llmobs.wrap({ kind: 'retrieval' }, myRetrieval)

          wrappedMyRetrieval('input')

          assertObjectContains(LLMObsTagger.tagMap.get(span), {
            '_ml_obs.sample_rate': '1',
            '_ml_obs.sampling_decision': '1',
            '_ml_obs.meta.span.kind': 'retrieval',
            '_ml_obs.meta.ml_app': 'mlApp',
            '_ml_obs.llmobs_parent_id': 'undefined',
            '_ml_obs.meta.input.value': 'input',
          })
        })

        it('auto-annotates experiment spans without stringifying structured values', () => {
          let span
          const output = { status: 'ok', nested: { count: 3 } }
          function experimentTask (input) {
            span = llmobs._active()
            return output
          }

          const wrappedExperimentTask = llmobs.wrap({ kind: 'experiment' }, experimentTask)

          wrappedExperimentTask({ prompt: 'smoke test' })

          assertObjectContains(LLMObsTagger.tagMap.get(span), {
            '_ml_obs.meta.span.kind': 'experiment',
            '_ml_obs.meta.input': { prompt: 'smoke test' },
            '_ml_obs.meta.output': output,
          })
        })

        it('does not crash for auto-annotation values that are overriden', () => {
          const circular = {}
          circular.circular = circular

          let span
          function myWorkflow (input) {
            span = llmobs._active()
            llmobs.annotate({
              inputData: 'circular',
              outputData: 'foo',
            })
            return ''
          }

          const wrappedMyWorkflow = llmobs.wrap({ kind: 'workflow' }, myWorkflow)
          wrappedMyWorkflow(circular)

          assertObjectContains(LLMObsTagger.tagMap.get(span), {
            '_ml_obs.sample_rate': '1',
            '_ml_obs.sampling_decision': '1',
            '_ml_obs.meta.span.kind': 'workflow',
            '_ml_obs.meta.ml_app': 'mlApp',
            '_ml_obs.llmobs_parent_id': 'undefined',
            '_ml_obs.meta.input.value': 'circular',
            '_ml_obs.meta.output.value': 'foo',
          })
        })

        it('only auto-annotates input on error', () => {
          let span
          function myTask (foo, bar) {
            span = llmobs._active()
            throw new Error('error')
          }

          const wrappedMyTask = llmobs.wrap({ kind: 'task' }, myTask)

          assert.throws(() => wrappedMyTask('foo', 'bar'))

          assertObjectContains(LLMObsTagger.tagMap.get(span), {
            '_ml_obs.sample_rate': '1',
            '_ml_obs.sampling_decision': '1',
            '_ml_obs.meta.span.kind': 'task',
            '_ml_obs.meta.ml_app': 'mlApp',
            '_ml_obs.llmobs_parent_id': 'undefined',
            '_ml_obs.meta.input.value': JSON.stringify({ foo: 'foo', bar: 'bar' }),
          })
        })

        it('only auto-annotates input on error for promises', () => {
          let span
          function myTask (foo, bar) {
            span = llmobs._active()
            return Promise.reject(new Error('error'))
          }

          const wrappedMyTask = llmobs.wrap({ kind: 'task' }, myTask)

          return wrappedMyTask('foo', 'bar')
            .catch(() => {
              assertObjectContains(LLMObsTagger.tagMap.get(span), {
                '_ml_obs.sample_rate': '1',
                '_ml_obs.sampling_decision': '1',
                '_ml_obs.meta.span.kind': 'task',
                '_ml_obs.meta.ml_app': 'mlApp',
                '_ml_obs.llmobs_parent_id': 'undefined',
                '_ml_obs.meta.input.value': JSON.stringify({ foo: 'foo', bar: 'bar' }),
              })
            })
        })

        it('auto-annotates the inputs of the callback function as the outputs for the span', () => {
          let span
          function myWorkflow (input, cb) {
            span = llmobs._active()
            setTimeout(() => {
              cb(null, 'output')
            }, 1000)
          }

          const wrappedMyWorkflow = llmobs.wrap({ kind: 'workflow' }, myWorkflow)
          wrappedMyWorkflow('input', (err, res) => {
            assert.ok(err == null, `Expected ${err} == null`)
            assert.strictEqual(res, 'output')
          })

          clock.tick(1000)

          assertObjectContains(LLMObsTagger.tagMap.get(span), {
            '_ml_obs.sample_rate': '1',
            '_ml_obs.sampling_decision': '1',
            '_ml_obs.meta.span.kind': 'workflow',
            '_ml_obs.meta.ml_app': 'mlApp',
            '_ml_obs.llmobs_parent_id': 'undefined',
            '_ml_obs.meta.input.value': JSON.stringify({ input: 'input' }),
            '_ml_obs.meta.output.value': 'output',
          })
        })

        it('ignores the error portion of the callback for auto-annotation', () => {
          let span
          function myWorkflow (input, cb) {
            span = llmobs._active()
            setTimeout(() => {
              cb(new Error('error'), 'output')
            }, 1000)
          }

          const wrappedMyWorkflow = llmobs.wrap({ kind: 'workflow' }, myWorkflow)
          wrappedMyWorkflow('input', (err, res) => {
            assert.ok(err)
            assert.strictEqual(res, 'output')
          })

          clock.tick(1000)

          assertObjectContains(LLMObsTagger.tagMap.get(span), {
            '_ml_obs.sample_rate': '1',
            '_ml_obs.sampling_decision': '1',
            '_ml_obs.meta.span.kind': 'workflow',
            '_ml_obs.meta.ml_app': 'mlApp',
            '_ml_obs.llmobs_parent_id': 'undefined',
            '_ml_obs.meta.input.value': JSON.stringify({ input: 'input' }),
            '_ml_obs.meta.output.value': 'output',
          })
        })

        it('auto-annotates the first argument of the callback as the output if it is not an error', () => {
          let span
          function myWorkflow (input, cb) {
            span = llmobs._active()
            setTimeout(() => {
              cb('output', 'ignore') // eslint-disable-line n/no-callback-literal
            }, 1000)
          }

          const wrappedMyWorkflow = llmobs.wrap({ kind: 'workflow' }, myWorkflow)
          wrappedMyWorkflow('input', (res, irrelevant) => {
            assert.strictEqual(res, 'output')
            assert.strictEqual(irrelevant, 'ignore')
          })

          clock.tick(1000)

          assertObjectContains(LLMObsTagger.tagMap.get(span), {
            '_ml_obs.sample_rate': '1',
            '_ml_obs.sampling_decision': '1',
            '_ml_obs.meta.span.kind': 'workflow',
            '_ml_obs.meta.ml_app': 'mlApp',
            '_ml_obs.llmobs_parent_id': 'undefined',
            '_ml_obs.meta.input.value': JSON.stringify({ input: 'input' }),
            '_ml_obs.meta.output.value': 'output',
          })
        })

        it('maintains context consistent with the tracer', () => {
          let llmSpan, workflowSpan, taskSpan

          function myLlm (input, cb) {
            llmSpan = llmobs._active()
            setTimeout(() => {
              cb(null, 'output')
            }, 1000)
          }
          const myWrappedLlm = llmobs.wrap({ kind: 'llm' }, myLlm)

          llmobs.trace({ kind: 'workflow', name: 'myWorkflow' }, _workflow => {
            workflowSpan = _workflow
            tracer.trace('apmOperation', () => {
              myWrappedLlm('input', (err, res) => {
                assert.ok(err == null, `Expected ${err} == null`)
                assert.strictEqual(res, 'output')
                llmobs.trace({ kind: 'task', name: 'afterLlmTask' }, _task => {
                  taskSpan = _task

                  const llmParentId = LLMObsTagger.tagMap.get(llmSpan)['_ml_obs.llmobs_parent_id']
                  assert.strictEqual(llmParentId, workflowSpan.context().toSpanId())

                  const taskParentId = LLMObsTagger.tagMap.get(taskSpan)['_ml_obs.llmobs_parent_id']
                  assert.strictEqual(taskParentId, workflowSpan.context().toSpanId())
                })
              })
            })
          })
        })

        // TODO: need span kind optional for this test
        it.skip('sets the span name to "unnamed-anonymous-function" if no name is provided', () => {
          let span
          const fn = llmobs.wrap({ kind: 'workflow' }, () => {
            span = llmobs._active()
          })

          fn()

          assert.strictEqual(span.context()._name, 'unnamed-anonymous-function')
        })
      })

      describe('parentage', () => {
        it('starts a span with a distinct trace id', () => {
          let span
          const fn = llmobs.wrap({ kind: 'workflow', name: 'test' }, () => {
            span = llmobs._active()
          })

          fn()

          const llmobsTraceId = LLMObsTagger.tagMap.get(span)['_ml_obs.trace_id']
          assert.ok(llmobsTraceId)
          assert.notStrictEqual(llmobsTraceId, span.context().toTraceId(true))
        })

        it('sets span parentage correctly', () => {
          let outerLLMSpan, innerLLMSpan

          function outer () {
            outerLLMSpan = llmobs._active()
            innerWrapped()
          }

          function inner () {
            innerLLMSpan = llmobs._active()
            assert.strictEqual(
              LLMObsTagger.tagMap.get(innerLLMSpan)['_ml_obs.llmobs_parent_id'],
              outerLLMSpan.context().toSpanId()
            )

            assert.equal(
              LLMObsTagger.tagMap.get(innerLLMSpan)['_ml_obs.trace_id'],
              LLMObsTagger.tagMap.get(outerLLMSpan)['_ml_obs.trace_id']
            )
          }

          const outerWrapped = llmobs.wrap({ kind: 'workflow' }, outer)
          const innerWrapped = llmobs.wrap({ kind: 'task' }, inner)

          outerWrapped()
        })

        it('maintains llmobs parentage separately from apm spans', () => {
          let outerLLMObsSpan, innerLLMObsSpan

          function outerLLMObs () {
            outerLLMObsSpan = llmobs._active()
            assert.strictEqual(outerLLMObsSpan, tracer.scope().active())

            apmWrapped()
          }
          function apm () {
            assert.strictEqual(llmobs._active(), outerLLMObsSpan)
            innerWrapped()
          }
          function innerLLMObs () {
            innerLLMObsSpan = llmobs._active()
            assert.strictEqual(innerLLMObsSpan, tracer.scope().active())
            assert.strictEqual(
              LLMObsTagger.tagMap.get(innerLLMObsSpan)['_ml_obs.llmobs_parent_id'],
              outerLLMObsSpan.context().toSpanId()
            )

            assert.equal(
              LLMObsTagger.tagMap.get(innerLLMObsSpan)['_ml_obs.trace_id'],
              LLMObsTagger.tagMap.get(outerLLMObsSpan)['_ml_obs.trace_id']
            )
          }

          const outerWrapped = llmobs.wrap({ kind: 'workflow' }, outerLLMObs)
          const apmWrapped = tracer.wrap('workflow', apm)
          const innerWrapped = llmobs.wrap({ kind: 'workflow' }, innerLLMObs)

          outerWrapped()
        })

        it('starts different traces for llmobs spans as child spans of an apm root span', () => {
          let traceId1, traceId2, apmTraceId
          function apm () {
            apmTraceId = tracer.scope().active().context().toTraceId(true)
            llmObsWrapped1()
            llmObsWrapped2()
          }
          function llmObs1 () {
            traceId1 = LLMObsTagger.tagMap.get(llmobs._active())['_ml_obs.trace_id']
          }
          function llmObs2 () {
            traceId2 = LLMObsTagger.tagMap.get(llmobs._active())['_ml_obs.trace_id']
          }

          const apmWrapped = tracer.wrap('workflow', apm)
          const llmObsWrapped1 = llmobs.wrap({ kind: 'workflow' }, llmObs1)
          const llmObsWrapped2 = llmobs.wrap({ kind: 'workflow' }, llmObs2)

          apmWrapped()

          assert.notStrictEqual(traceId1, traceId2)
          assert.notStrictEqual(traceId1, apmTraceId)
          assert.notStrictEqual(traceId2, apmTraceId)
        })

        it('maintains the llmobs parentage when callbacks are used', () => {
          let outerSpan
          function outer () {
            outerSpan = llmobs._active()
            wrappedInner1(() => {})
            assert.strictEqual(outerSpan, tracer.scope().active())
            wrappedInner2()
          }

          function inner1 (cb) {
            const inner = tracer.scope().active()
            assert.strictEqual(llmobs._active(), inner)
            assert.strictEqual(
              LLMObsTagger.tagMap.get(inner)['_ml_obs.llmobs_parent_id'],
              outerSpan.context().toSpanId()
            )
            cb()
          }

          function inner2 () {
            const inner = tracer.scope().active()
            assert.strictEqual(llmobs._active(), inner)
            assert.strictEqual(
              LLMObsTagger.tagMap.get(inner)['_ml_obs.llmobs_parent_id'],
              outerSpan.context().toSpanId()
            )
          }

          const wrappedOuter = llmobs.wrap({ kind: 'workflow' }, outer)
          const wrappedInner1 = llmobs.wrap({ kind: 'task' }, inner1)
          const wrappedInner2 = llmobs.wrap({ kind: 'task' }, inner2)

          wrappedOuter()
        })
      })

      it('passes the options to the tagger correctly', () => {
        let span

        const fn = llmobs.wrap({
          kind: 'workflow',
          name: 'test',
          mlApp: 'override',
          sessionId: 'sessionId',
          modelName: 'modelName',
          modelProvider: 'modelProvider',
        }, () => {
          span = llmobs._active()
        })

        fn()

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'workflow',
          '_ml_obs.meta.ml_app': 'override',
          '_ml_obs.meta.model_name': 'modelName',
          '_ml_obs.meta.model_provider': 'modelProvider',
          '_ml_obs.session_id': 'sessionId',
          '_ml_obs.llmobs_parent_id': 'undefined',
        })
      })
    })
    describe('version option', () => {
      beforeEach(() => {
        sinon.spy(tracer._tracer._exporter, 'export')
      })

      afterEach(() => {
        tracer._tracer._exporter.export.restore()
      })

      function emittedTags (name) {
        const span = tracer._tracer._exporter.export.getCalls()
          .flatMap(call => call.args[0])
          .find(span => span.name === name)
        assert.ok(span, `Expected an exported span named ${name}`)
        return Object.entries(span.meta_struct._llmobs.tags).map(([key, value]) => `${key}:${value}`)
      }

      it('reports the version on an agent span started with trace, and not on the APM span options', () => {
        sinon.spy(llmobs._tracer, 'trace')
        try {
          llmobs.trace({ kind: 'agent', name: 'agent', version: '2.1.0' }, () => {})
          assert.strictEqual(llmobs._tracer.trace.firstCall.args[1].version, undefined)
        } finally {
          llmobs._tracer.trace.restore()
        }

        assert.ok(emittedTags('agent').includes('agent_version:2.1.0'))
      })

      it('reports the version on an agent span started with wrap', () => {
        const agentFn = llmobs.wrap({ kind: 'agent', name: 'agent', version: '1.10' }, () => {})
        agentFn()

        assert.ok(emittedTags('agent').includes('agent_version:1.10'))
      })

      it('reports the version on a decorated agent method', () => {
        const decorator = llmobs.decorate({ kind: 'agent', version: '2.1.0' })
        const run = decorator(() => {}, { kind: 'method', name: 'run' })
        run()

        assert.ok(emittedTags('run').includes('agent_version:2.1.0'))
      })

      function hasNoVersion (name) {
        return !emittedTags(name).some(tag => tag.startsWith('agent_version:'))
      }

      it('reports the version on the spans the agent runs', () => {
        llmobs.trace({ kind: 'agent', name: 'agent', version: '1.0.0' }, () => {
          llmobs.trace({ kind: 'workflow', name: 'step' }, () => {
            llmobs.trace({ kind: 'llm', name: 'llm' }, () => {})
          })
          llmobs.trace({ kind: 'tool', name: 'tool' }, () => {})
        })

        for (const name of ['agent', 'step', 'llm', 'tool']) {
          assert.ok(emittedTags(name).includes('agent_version:1.0.0'), name)
        }
      })

      it('reports a nested agent version on the spans that nested agent runs', () => {
        llmobs.trace({ kind: 'agent', name: 'outer', version: '1.0.0' }, () => {
          llmobs.trace({ kind: 'agent', name: 'inner', version: '2.0.0' }, () => {
            llmobs.trace({ kind: 'llm', name: 'inner_llm' }, () => {})
          })
          llmobs.trace({ kind: 'llm', name: 'outer_llm' }, () => {})
        })

        assert.ok(emittedTags('inner_llm').includes('agent_version:2.0.0'))
        assert.ok(emittedTags('outer_llm').includes('agent_version:1.0.0'))
      })

      it('reports the outer version on a nested agent without one, and on the spans it runs', () => {
        llmobs.trace({ kind: 'agent', name: 'outer', version: '1.0.0' }, () => {
          llmobs.trace({ kind: 'agent', name: 'inner' }, () => {
            llmobs.trace({ kind: 'llm', name: 'llm' }, () => {})
          })
        })

        assert.ok(emittedTags('inner').includes('agent_version:1.0.0'))
        assert.ok(emittedTags('llm').includes('agent_version:1.0.0'))
      })

      it('warns when dropping a non-string version option on an agent span', () => {
        sinon.spy(logger, 'warn')
        try {
          llmobs.trace({ kind: 'agent', name: 'agent', version: 3 }, () => {})
          sinon.assert.calledOnceWithExactly(logger.warn, 'Dropping the agent version, it must be a string.')
        } finally {
          logger.warn.restore()
        }

        assert.ok(hasNoVersion('agent'))
      })

      it('wins over the version declared by an enclosing annotation context', () => {
        llmobs.annotationContext({ agent: { version: 'from_context', name: 'travel_desk' } }, () => {
          llmobs.trace({ kind: 'agent', name: 'agent', version: 'from_option' }, agentSpan => {
            assert.deepStrictEqual(LLMObsTagger.tagMap.get(agentSpan)['_ml_obs.meta.metadata._dd.agent_manifest'], {
              name: 'travel_desk',
            })
          })
        })

        assert.ok(emittedTags('agent').includes('agent_version:from_option'))
        assert.ok(!emittedTags('agent').includes('agent_version:from_context'))
      })

      it('is replaced by a later annotation', () => {
        llmobs.trace({ kind: 'agent', name: 'agent', version: '1.0.0' }, () => {
          llmobs.annotate({ agent: { version: '1.0.1' } })
        })

        assert.ok(emittedTags('agent').includes('agent_version:1.0.1'))
        assert.ok(!emittedTags('agent').includes('agent_version:1.0.0'))
      })

      for (const version of ['', 1.1, 0, { major: 1 }, 'release,canary']) {
        it(`ignores an unreportable version (${inspect(version)})`, () => {
          llmobs.trace({ kind: 'agent', name: 'agent', version }, () => {})

          assert.ok(!emittedTags('agent').some(tag => tag.startsWith('agent_version:')))
        })
      }

      it('drops the version on a non-agent span with a warning', () => {
        sinon.spy(logger, 'warn')
        try {
          llmobs.trace({ kind: 'workflow', name: 'workflow', version: '1.0.0' }, () => {})
          sinon.assert.calledWith(
            logger.warn,
            'Dropping the version option on a %s span, it is only supported for agent spans.',
            'workflow'
          )
        } finally {
          logger.warn.restore()
        }

        assert.ok(!emittedTags('workflow').some(tag => tag.startsWith('agent_version:')))
      })
    })
  })

  describe('annotate', () => {
    it('returns if llmobs is disabled', () => {
      tracer._tracer._config.llmobs.DD_LLMOBS_ENABLED = false
      sinon.spy(llmobs, '_active')
      llmobs.annotate()

      sinon.assert.notCalled(llmobs._active)
      llmobs._active.restore()

      tracer._tracer._config.llmobs.DD_LLMOBS_ENABLED = true
    })

    it('throws if no arguments are provided', () => {
      assert.throws(() => llmobs.annotate())
    })

    it('throws if there are no options given', () => {
      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        assert.throws(() => llmobs.annotate(span))

        // span should still exist in the registry, just with no annotations
        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'llm',
          '_ml_obs.meta.ml_app': 'mlApp',
          '_ml_obs.llmobs_parent_id': 'undefined',
        })
      })
    })

    it('throws if the provided span is not an LLMObs span', () => {
      tracer.trace('test', span => {
        assert.throws(() => llmobs.annotate(span, {}))

        const tag = LLMObsTagger.tagMap.get(span)
        assert.ok(tag == null, `Expected no LLMObs tag for span, got ${inspect(tag)}`)
      })
    })

    it('throws if the span is finished', () => {
      sinon.spy(llmobs._tagger, 'tagTextIO')
      llmobs.trace({ kind: 'workflow', name: 'outer' }, () => {
        let innerLLMSpan
        llmobs.trace({ kind: 'task', name: 'inner' }, _span => {
          innerLLMSpan = _span
        })

        assert.throws(() => llmobs.annotate(innerLLMSpan, {}))
        sinon.assert.notCalled(llmobs._tagger.tagTextIO)
      })
      llmobs._tagger.tagTextIO.restore()
    })

    it('throws for an llmobs span with an invalid kind', () => {
      // TODO this might end up being obsolete with llmobs span kind as optional
      sinon.spy(llmobs._tagger, 'tagLLMIO')
      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        LLMObsTagger.tagMap.get(span)['_ml_obs.meta.span.kind'] = undefined // somehow this is set
        assert.throws(() => llmobs.annotate(span, {}))
      })

      sinon.assert.notCalled(llmobs._tagger.tagLLMIO)
      llmobs._tagger.tagLLMIO.restore()
    })

    it('annotates the current active llmobs span in an llmobs scope', () => {
      sinon.spy(llmobs._tagger, 'tagTextIO')

      llmobs.trace({ kind: 'workflow', name: 'test' }, span => {
        const inputData = {}
        llmobs.annotate({ inputData })

        sinon.assert.calledWith(llmobs._tagger.tagTextIO, span, inputData, undefined)
      })

      llmobs._tagger.tagTextIO.restore()
    })

    it('annotates the current active llmobs span in an apm scope', () => {
      sinon.spy(llmobs._tagger, 'tagTextIO')

      llmobs.trace({ kind: 'workflow', name: 'test' }, llmobsSpan => {
        tracer.trace('apmSpan', () => {
          const inputData = {}
          llmobs.annotate({ inputData })

          sinon.assert.calledWith(llmobs._tagger.tagTextIO, llmobsSpan, inputData, undefined)
        })
      })

      llmobs._tagger.tagTextIO.restore()
    })

    it('annotates llm io for an llm span', () => {
      const inputData = [{ role: 'system', content: 'system prompt' }]
      const outputData = [{ role: 'ai', content: 'no question was asked' }]

      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        llmobs.annotate({ inputData, outputData })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'llm',
          '_ml_obs.meta.ml_app': 'mlApp',
          '_ml_obs.llmobs_parent_id': 'undefined',
          '_ml_obs.meta.input.messages': inputData,
          '_ml_obs.meta.output.messages': outputData,
        })
      })
    })

    it('annotates llm io with audio parts for an llm span', () => {
      const inputData = [
        { role: 'user', content: 'transcribe this', audioParts: [{ mimeType: 'audio/wav', content: 'aGVsbG8=' }] },
      ]
      const outputData = [
        { role: 'assistant', content: 'sure', audioParts: [{ mimeType: 'audio/mpeg', attachmentKey: 'key-123' }] },
      ]

      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        llmobs.annotate({ inputData, outputData })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'llm',
          '_ml_obs.meta.ml_app': 'mlApp',
          '_ml_obs.llmobs_parent_id': 'undefined',
          '_ml_obs.meta.input.messages': [
            {
              role: 'user',
              content: 'transcribe this',
              audio_parts: [{ mime_type: 'audio/wav', content: 'aGVsbG8=' }],
            },
          ],
          '_ml_obs.meta.output.messages': [
            {
              role: 'assistant',
              content: 'sure',
              audio_parts: [{ mime_type: 'audio/mpeg', attachment_key: 'key-123' }],
            },
          ],
        })
      })
    })

    it('annotates llm io with image parts for an llm span', () => {
      const inputData = [
        { role: 'user', content: 'describe this', imageParts: [{ mimeType: 'image/png', content: 'iVBORw0KGgo=' }] },
      ]
      const outputData = [
        { role: 'assistant', content: 'bands', imageParts: [{ mimeType: 'image/jpeg', attachmentKey: 'key-123' }] },
      ]

      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        llmobs.annotate({ inputData, outputData })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'llm',
          '_ml_obs.meta.ml_app': 'mlApp',
          '_ml_obs.llmobs_parent_id': 'undefined',
          '_ml_obs.meta.input.messages': [
            {
              role: 'user',
              content: 'describe this',
              image_parts: [{ mime_type: 'image/png', content: 'iVBORw0KGgo=' }],
            },
          ],
          '_ml_obs.meta.output.messages': [
            {
              role: 'assistant',
              content: 'bands',
              image_parts: [{ mime_type: 'image/jpeg', attachment_key: 'key-123' }],
            },
          ],
        })
      })
    })

    it('annotates embedding io for an embedding span', () => {
      const inputData = [{ text: 'input text' }]
      const outputData = 'documents embedded'

      llmobs.trace({ kind: 'embedding', name: 'test' }, span => {
        llmobs.annotate({ inputData, outputData })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'embedding',
          '_ml_obs.meta.ml_app': 'mlApp',
          '_ml_obs.llmobs_parent_id': 'undefined',
          '_ml_obs.meta.input.documents': inputData,
          '_ml_obs.meta.output.value': outputData,
        })
      })
    })

    it('annotates retrieval io for a retrieval span', () => {
      const inputData = 'input text'
      const outputData = [{ text: 'output text' }]

      llmobs.trace({ kind: 'retrieval', name: 'test' }, span => {
        llmobs.annotate({ inputData, outputData })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'retrieval',
          '_ml_obs.meta.ml_app': 'mlApp',
          '_ml_obs.llmobs_parent_id': 'undefined',
          '_ml_obs.meta.input.value': inputData,
          '_ml_obs.meta.output.documents': outputData,
        })
      })
    })

    it('annotates experiment io without stringifying structured values', () => {
      const inputData = { prompt: 'smoke test' }
      const outputData = {
        status: 'ok',
        count: 3,
        nested: { a: 1, b: [1, 2, 3] },
      }

      llmobs.trace({ kind: 'experiment', name: 'test' }, span => {
        llmobs.annotate({ inputData, outputData })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.meta.span.kind': 'experiment',
          '_ml_obs.meta.input': inputData,
          '_ml_obs.meta.output': outputData,
        })
      })
    })

    it('annotates metadata if present', () => {
      const metadata = { response_type: 'json' }

      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        llmobs.annotate({ metadata })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'llm',
          '_ml_obs.meta.ml_app': 'mlApp',
          '_ml_obs.llmobs_parent_id': 'undefined',
          '_ml_obs.meta.metadata': metadata,
        })
      })
    })

    it('annotates metrics if present', () => {
      const metrics = { score: 0.6 }

      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        llmobs.annotate({ metrics })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'llm',
          '_ml_obs.meta.ml_app': 'mlApp',
          '_ml_obs.llmobs_parent_id': 'undefined',
          '_ml_obs.metrics': metrics,
        })
      })
    })

    it('annotates tags if present', () => {
      const tags = { 'custom.tag': 'value' }

      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        llmobs.annotate({ tags })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'llm',
          '_ml_obs.meta.ml_app': 'mlApp',
          '_ml_obs.llmobs_parent_id': 'undefined',
          '_ml_obs.tags': tags,
        })
      })
    })

    describe('agent', () => {
      const MANIFEST = '_ml_obs.meta.metadata._dd.agent_manifest'
      const VERSION = '_ml_obs.agent_version'

      it('records the version and manifest on an agent span', () => {
        const agent = {
          name: 'travel_desk',
          instructions: 'Book travel.',
          model: 'gpt-4o',
          tools: [{ name: 'get_weather', parameters: { city: { type: 'string', required: true } } }],
        }

        llmobs.trace({ kind: 'agent', name: 'test' }, span => {
          llmobs.annotate({
            agent: {
              ...agent,
              version: '2.1.0',
              modelSettings: { temperature: 0.1, extra_headers: { authorization: 'secret' } },
            },
          })

          const tags = LLMObsTagger.tagMap.get(span)
          assert.strictEqual(tags[VERSION], '2.1.0')
          assert.deepStrictEqual(tags[MANIFEST], {
            ...agent,
            model_settings: { temperature: 0.1 },
          })
        })
      })

      it('emits the manifest named after the span and the version tag on the APM span', () => {
        let agentSpan
        llmobs.trace({ kind: 'agent', name: 'travel_desk_span' }, span => {
          agentSpan = span
          llmobs.annotate({ agent: { version: '2.1.0', model: 'gpt-4o' } })
        })

        assert.deepStrictEqual(agentSpan.meta_struct._llmobs.meta.metadata, {
          _dd: { agent_manifest: { framework: 'manual', model: 'gpt-4o', name: 'travel_desk_span' } },
        })
        assert.strictEqual(agentSpan.meta_struct._llmobs.tags.agent_version, '2.1.0')
        sinon.assert.notCalled(LLMObsSpanWriter.prototype.append)
      })

      it('does not store a manifest for a version-only agent', () => {
        llmobs.trace({ kind: 'agent', name: 'test' }, span => {
          llmobs.annotate({ agent: { version: '1.0.0' } })

          const tags = LLMObsTagger.tagMap.get(span)
          assert.strictEqual(tags[VERSION], '1.0.0')
          assert.strictEqual(tags[MANIFEST], undefined)
        })
      })

      it('shallow-updates the manifest across repeated annotations', () => {
        llmobs.trace({ kind: 'agent', name: 'test' }, span => {
          llmobs.annotate({
            agent: {
              name: 'first',
              model: 'gpt-4o',
              modelSettings: { temperature: 0.1, max_tokens: 10, tool_choice: 'auto' },
              tools: [{ name: 'one' }, { name: 'two' }],
            },
          })
          llmobs.annotate({
            agent: {
              name: 'second',
              model: '',
              instructions: null,
              modelSettings: { temperature: 0.5, tool_choice: '' },
              tools: [{ name: 'three' }],
            },
          })
          llmobs.annotate({ agent: { name: 42, modelSettings: { extra_headers: { authorization: 'secret' } } } })

          assert.deepStrictEqual(LLMObsTagger.tagMap.get(span)[MANIFEST], {
            name: 'second',
            model: 'gpt-4o',
            model_settings: { temperature: 0.5 },
            tools: [{ name: 'three' }],
          })
        })
      })

      it('emits the declared version over a user tag of the same name', () => {
        llmobs.trace({ kind: 'agent', name: 'test' }, () => {
          llmobs.annotate({ tags: { team: 'ml', agent_version: 'from_tags' }, agent: { version: '1.0.0' } })
        })

        const span = tracer._tracer._processor.process.getCall(0).args[0]
        const { tags } = span.meta_struct._llmobs
        assert.strictEqual(tags.team, 'ml')
        assert.strictEqual(tags.agent_version, '1.0.0')
      })

      it('drops the agent on a non-agent span with a warning', () => {
        sinon.spy(logger, 'warn')
        try {
          llmobs.trace({ kind: 'workflow', name: 'test' }, span => {
            llmobs.annotate({ agent: { version: '1.0.0', name: 'travel_desk' } })

            const tags = LLMObsTagger.tagMap.get(span)
            assert.strictEqual(tags[VERSION], undefined)
            assert.strictEqual(tags[MANIFEST], undefined)
          })
          sinon.assert.calledWithMatch(logger.warn, 'Dropping agent annotation on non-agent span kind')
        } finally {
          logger.warn.restore()
        }
      })

      it('drops a non-object agent with a warning', () => {
        sinon.spy(logger, 'warn')
        try {
          llmobs.trace({ kind: 'agent', name: 'test' }, span => {
            llmobs.annotate({ agent: 'travel_desk' })

            const tags = LLMObsTagger.tagMap.get(span)
            assert.strictEqual(tags[VERSION], undefined)
            assert.strictEqual(tags[MANIFEST], undefined)
          })
          sinon.assert.calledWith(logger.warn, 'Dropping agent annotation, the agent must be a plain object.')
        } finally {
          logger.warn.restore()
        }
      })

      it('does not throw on an agent whose fields cannot be read', () => {
        const agent = {}
        Object.defineProperty(agent, 'instructions', { enumerable: true, get () { throw new Error('dynamic') } })

        llmobs.trace({ kind: 'agent', name: 'test' }, span => {
          llmobs.annotate({ agent })
          assert.strictEqual(LLMObsTagger.tagMap.get(span)[MANIFEST], undefined)
        })
      })
    })

    it('annotates costTags if present', () => {
      const tags = { team: 'ml', feature: 'chatbot', debug_id: 'abc' }

      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        llmobs.annotate({ tags, costTags: ['team', 'feature'] })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'llm',
          '_ml_obs.meta.ml_app': 'mlApp',
          '_ml_obs.llmobs_parent_id': 'undefined',
          '_ml_obs.tags': tags,
          '_ml_obs.meta.metadata._dd.cost_tags': ['team', 'feature'],
        })
      })
    })

    it('dedupes costTags across annotations', () => {
      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        llmobs.annotate({
          tags: { team: 'ml', feature: 'chatbot' },
          costTags: ['team', 'feature', 'team'],
        })
        llmobs.annotate({
          tags: { project: 'alpha' },
          costTags: ['feature', 'project'],
        })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'llm',
          '_ml_obs.meta.ml_app': 'mlApp',
          '_ml_obs.llmobs_parent_id': 'undefined',
          '_ml_obs.tags': { team: 'ml', feature: 'chatbot', project: 'alpha' },
          '_ml_obs.meta.metadata._dd.cost_tags': ['team', 'feature', 'project'],
        })
      })
    })

    it('skips invalid costTags entries', () => {
      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        llmobs.annotate({ tags: { team: 'ml' }, costTags: ['team', 'missing', 123] })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'llm',
          '_ml_obs.meta.ml_app': 'mlApp',
          '_ml_obs.llmobs_parent_id': 'undefined',
          '_ml_obs.tags': { team: 'ml' },
          '_ml_obs.meta.metadata._dd.cost_tags': ['team'],
        })
      })
    })

    it('rejects non-array costTags', () => {
      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        llmobs.annotate({ tags: { team: 'ml' }, costTags: 'team' })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'llm',
          '_ml_obs.meta.ml_app': 'mlApp',
          '_ml_obs.llmobs_parent_id': 'undefined',
          '_ml_obs.tags': { team: 'ml' },
        })
      })
    })

    it('does not set costTags for an empty list', () => {
      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        llmobs.annotate({ tags: { team: 'ml' }, costTags: [] })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'llm',
          '_ml_obs.meta.ml_app': 'mlApp',
          '_ml_obs.llmobs_parent_id': 'undefined',
          '_ml_obs.tags': { team: 'ml' },
        })
      })
    })

    it('ignores null costTags', () => {
      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        llmobs.annotate({ tags: { team: 'ml' }, costTags: null })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'llm',
          '_ml_obs.meta.ml_app': 'mlApp',
          '_ml_obs.llmobs_parent_id': 'undefined',
          '_ml_obs.tags': { team: 'ml' },
        })
      })
    })

    it('annotates toolDefinitions if present', () => {
      const toolDefinitions = [
        { name: 'get_weather', description: 'Gets the weather', schema: { type: 'object' }, version: '1.0' },
        { name: 'get_time' },
      ]

      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        llmobs.annotate({ toolDefinitions })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'llm',
          '_ml_obs.meta.ml_app': 'mlApp',
          '_ml_obs.llmobs_parent_id': 'undefined',
          '_ml_obs.meta.tool_definitions': toolDefinitions,
        })
      })
    })

    it('strips invalid optional fields from toolDefinitions items', () => {
      const toolDefinitions = [
        { name: 'get_weather', description: 123, schema: 'not-an-object', version: 456 },
      ]

      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        llmobs.annotate({ toolDefinitions })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'llm',
          '_ml_obs.meta.ml_app': 'mlApp',
          '_ml_obs.llmobs_parent_id': 'undefined',
          '_ml_obs.meta.tool_definitions': [{ name: 'get_weather' }],
        })
      })
    })

    it('skips toolDefinitions items missing a name', () => {
      const toolDefinitions = [
        { description: 'no name here' },
        { name: 'valid_tool' },
      ]

      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        llmobs.annotate({ toolDefinitions })

        assertObjectContains(LLMObsTagger.tagMap.get(span), {
          '_ml_obs.sample_rate': '1',
          '_ml_obs.sampling_decision': '1',
          '_ml_obs.meta.span.kind': 'llm',
          '_ml_obs.meta.ml_app': 'mlApp',
          '_ml_obs.llmobs_parent_id': 'undefined',
          '_ml_obs.meta.tool_definitions': [{ name: 'valid_tool' }],
        })
      })
    })

    it('rejects non array toolDefinitions', () => {
      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        assert.throws(() => llmobs.annotate({ toolDefinitions: 'not an array' }))
      })
    })

    it('rejects empty toolDefinitions array', () => {
      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        assert.throws(() => llmobs.annotate({ toolDefinitions: [] }))
      })
    })

    it('rejects toolDefinitions where all items are invalid', () => {
      llmobs.trace({ kind: 'llm', name: 'test' }, span => {
        assert.throws(() => llmobs.annotate({ toolDefinitions: [{ description: 'no name' }, 'not an object'] }))
      })
    })
  })

  describe('annotationContext', () => {
    it('applies costTags to spans created in the context', () => {
      llmobs.annotationContext({ tags: { team: 'ml', feature: 'chatbot' }, costTags: ['team', 'feature'] }, () => {
        llmobs.trace({ kind: 'llm', name: 'test' }, span => {
          assertObjectContains(LLMObsTagger.tagMap.get(span), {
            '_ml_obs.sample_rate': '1',
            '_ml_obs.sampling_decision': '1',
            '_ml_obs.meta.span.kind': 'llm',
            '_ml_obs.meta.ml_app': 'mlApp',
            '_ml_obs.llmobs_parent_id': 'undefined',
            '_ml_obs.tags': { team: 'ml', feature: 'chatbot' },
            '_ml_obs.meta.metadata._dd.cost_tags': ['team', 'feature'],
          })
        })
      })
    })

    it('does not retain costTags for tags added after the span starts', () => {
      llmobs.annotationContext({ costTags: ['team'] }, () => {
        llmobs.trace({ kind: 'llm', name: 'test' }, span => {
          llmobs.annotate({ tags: { team: 'ml' } })

          assertObjectContains(LLMObsTagger.tagMap.get(span), {
            '_ml_obs.sample_rate': '1',
            '_ml_obs.sampling_decision': '1',
            '_ml_obs.meta.span.kind': 'llm',
            '_ml_obs.meta.ml_app': 'mlApp',
            '_ml_obs.llmobs_parent_id': 'undefined',
            '_ml_obs.tags': { team: 'ml' },
          })
        })
      })
    })

    it('keeps inherited experiment tags alongside, and authoritative over, tags from a nested context', () => {
      const experimentTags = { experiment_id: 'exp-1', run_id: 'run-1', run_iteration: 1 }

      llmobs.trace({ kind: 'experiment', name: 'task', _experimentTags: experimentTags }, () => {
        llmobs.trace({ kind: 'workflow', name: 'answer' }, () => {
          // A colliding run_id must not reassign the span to another run.
          llmobs.annotationContext({ tags: { team: 'ml', run_id: 'user-run' } }, () => {
            llmobs.trace({ kind: 'llm', name: 'call' }, span => {
              assertObjectContains(LLMObsTagger.tagMap.get(span), {
                '_ml_obs.tags': { ...experimentTags, team: 'ml' },
              })
            })
          })
        })
      })

      // Spans started after the experiment span ends do not inherit its tags.
      llmobs.trace({ kind: 'workflow', name: 'unrelated' }, span => {
        assert.strictEqual(LLMObsTagger.tagMap.get(span)['_ml_obs.tags'], undefined)
      })
    })

    describe('agent', () => {
      const MANIFEST = '_ml_obs.meta.metadata._dd.agent_manifest'
      const VERSION = '_ml_obs.agent_version'

      function tagsOf (span) {
        return LLMObsTagger.tagMap.get(span)
      }

      function emittedEvent (name) {
        const call = LLMObsSpanProcessor.prototype.process.getCalls().find(call => call.args[0]._name === name)
        return call?.args[0].meta_struct?._llmobs
      }

      function createPluginTagger () {
        return new LLMObsTagger({ llmobs: { DD_LLMOBS_ENABLED: true }, service: 'service' }, true)
      }

      it('emits the declaration on agent spans only', () => {
        llmobs.annotationContext({ agent: { version: '1.0.0', name: 'travel_desk' } }, () => {
          llmobs.trace({ kind: 'workflow', name: 'workflow' }, () => {
            llmobs.trace({ kind: 'agent', name: 'agent' }, agentSpan => {
              assert.strictEqual(tagsOf(agentSpan)[VERSION], '1.0.0')
              assert.deepStrictEqual(tagsOf(agentSpan)[MANIFEST], { name: 'travel_desk' })
            })
          })
        })

        assert.strictEqual(emittedEvent('agent').tags.agent_version, '1.0.0')
        const workflow = emittedEvent('workflow')
        assert.strictEqual(workflow.tags.agent_version, undefined)
        assert.strictEqual(workflow.meta.metadata, undefined)
      })

      it('emits the context version on the spans an agent in the block runs', () => {
        llmobs.annotationContext({ agent: { version: '1.0.0' } }, () => {
          llmobs.trace({ kind: 'workflow', name: 'workflow' }, () => {
            llmobs.trace({ kind: 'agent', name: 'agent' }, () => {
              llmobs.trace({ kind: 'llm', name: 'llm' }, () => {})
            })
          })
        })

        assert.strictEqual(emittedEvent('llm').tags.agent_version, '1.0.0')
        assert.strictEqual(emittedEvent('workflow').tags.agent_version, undefined)
      })

      it('emits the manifest and version on the span event', () => {
        llmobs.annotationContext({ agent: { version: '1.0.0', instructions: 'Book travel.' } }, () => {
          llmobs.trace({ kind: 'agent', name: 'travel_desk' }, () => {})
        })

        const event = emittedEvent('travel_desk')
        assert.deepStrictEqual(event.meta.metadata, {
          _dd: { agent_manifest: { framework: 'manual', instructions: 'Book travel.', name: 'travel_desk' } },
        })
        assert.strictEqual(event.tags.agent_version, '1.0.0')
      })

      it('declares every agent span in the block, nested and sibling ones included', () => {
        llmobs.annotationContext({ agent: { version: '1.0.0', name: 'travel_desk' } }, () => {
          llmobs.trace({ kind: 'workflow', name: 'workflow' }, () => {
            llmobs.trace({ kind: 'agent', name: 'outer' }, outer => {
              llmobs.trace({ kind: 'workflow', name: 'step' }, () => {
                llmobs.trace({ kind: 'agent', name: 'inner' }, inner => {
                  assert.strictEqual(tagsOf(inner)[VERSION], '1.0.0')
                  assert.deepStrictEqual(tagsOf(inner)[MANIFEST], { name: 'travel_desk' })
                })
              })
              assert.deepStrictEqual(tagsOf(outer)[MANIFEST], { name: 'travel_desk' })
            })
            llmobs.trace({ kind: 'agent', name: 'sibling' }, sibling => {
              assert.deepStrictEqual(tagsOf(sibling)[MANIFEST], { name: 'travel_desk' })
            })
          })
        })

        for (const name of ['outer', 'inner', 'sibling']) {
          assert.deepStrictEqual(emittedEvent(name).meta.metadata._dd.agent_manifest, {
            framework: 'manual',
            name: 'travel_desk',
          })
        }
        assert.strictEqual(emittedEvent('workflow').meta.metadata, undefined)
      })

      it('lets a nested block declare the nested agent span', () => {
        llmobs.annotationContext({ agent: { name: 'outer_agent', model: 'gpt-4o' } }, () => {
          llmobs.trace({ kind: 'agent', name: 'outer' }, outer => {
            llmobs.annotationContext({ agent: { name: 'inner_agent' } }, () => {
              llmobs.trace({ kind: 'agent', name: 'inner' }, inner => {
                assert.deepStrictEqual(tagsOf(inner)[MANIFEST], { name: 'inner_agent', model: 'gpt-4o' })
              })
            })
            assert.deepStrictEqual(tagsOf(outer)[MANIFEST], { name: 'outer_agent', model: 'gpt-4o' })
          })
        })
      })

      it('shallow-updates nested blocks onto one agent span, the inner block winning', () => {
        llmobs.annotationContext({
          agent: { version: '1.0.0', name: 'outer_agent', model: 'gpt-4o', modelSettings: { temperature: 0.1 } },
        }, () => {
          llmobs.annotationContext({
            agent: { version: '2.0.0', name: 'inner_agent', modelSettings: { top_p: 0.9 } },
          }, () => {
            llmobs.trace({ kind: 'agent', name: 'agent' }, agentSpan => {
              assert.strictEqual(tagsOf(agentSpan)[VERSION], '2.0.0')
              assert.deepStrictEqual(tagsOf(agentSpan)[MANIFEST], {
                name: 'inner_agent',
                model: 'gpt-4o',
                model_settings: { top_p: 0.9 },
              })
            })
          })
        })
      })

      it('keeps the outer version when a nested block declares a non-string one', () => {
        llmobs.annotationContext({ agent: { version: '1.0.0' } }, () => {
          llmobs.annotationContext({ agent: { version: 2, name: 'inner_agent' } }, () => {
            llmobs.trace({ kind: 'agent', name: 'agent' }, () => {})
          })
        })

        assert.strictEqual(emittedEvent('agent').tags.agent_version, '1.0.0')
      })

      it('lets a direct annotation override the context declaration on a nested agent span', () => {
        llmobs.annotationContext({ agent: { name: 'travel_desk' } }, () => {
          llmobs.trace({ kind: 'agent', name: 'outer' }, outer => {
            llmobs.trace({ kind: 'agent', name: 'inner' }, inner => {
              llmobs.annotate({ agent: { name: 'weather', instructions: 'Check the weather.' } })
              assert.deepStrictEqual(tagsOf(inner)[MANIFEST], { name: 'weather', instructions: 'Check the weather.' })
            })
            assert.deepStrictEqual(tagsOf(outer)[MANIFEST], { name: 'travel_desk' })
          })
        })
      })

      it('merges a direct annotation onto the context declaration', () => {
        llmobs.annotationContext({ agent: { version: '1.0.0', name: 'travel_desk', model: 'gpt-4o' } }, () => {
          llmobs.trace({ kind: 'agent', name: 'agent' }, agentSpan => {
            llmobs.annotate({ agent: { version: '1.0.1', model: 'gpt-4o-mini' } })
            assert.strictEqual(tagsOf(agentSpan)[VERSION], '1.0.1')
            assert.deepStrictEqual(tagsOf(agentSpan)[MANIFEST], { name: 'travel_desk', model: 'gpt-4o-mini' })
          })
        })
      })

      it('does not share the context declaration between agent spans', () => {
        llmobs.annotationContext({ agent: { name: 'travel_desk' } }, () => {
          llmobs.trace({ kind: 'agent', name: 'first' }, () => {
            llmobs.annotate({ agent: { model: 'gpt-4o' } })
          })
          llmobs.trace({ kind: 'agent', name: 'second' }, second => {
            assert.deepStrictEqual(tagsOf(second)[MANIFEST], { name: 'travel_desk' })
          })
        })
      })

      it('snapshots the declaration when the context is entered', () => {
        const agent = { version: '1.0.0', instructions: 'first' }
        llmobs.annotationContext({ agent }, () => {
          agent.version = '2.0.0'
          agent.instructions = 'second'
          llmobs.trace({ kind: 'agent', name: 'agent' }, agentSpan => {
            assert.strictEqual(tagsOf(agentSpan)[VERSION], '1.0.0')
            assert.deepStrictEqual(tagsOf(agentSpan)[MANIFEST], { instructions: 'first' })
          })
        })
      })

      it('warns on and ignores a malformed agent', () => {
        sinon.spy(logger, 'warn')
        try {
          llmobs.annotationContext({ agent: 'travel_desk' }, () => {
            llmobs.trace({ kind: 'agent', name: 'agent' }, agentSpan => {
              assert.strictEqual(tagsOf(agentSpan)[VERSION], undefined)
              assert.strictEqual(tagsOf(agentSpan)[MANIFEST], undefined)
            })
          })
          sinon.assert.calledWith(logger.warn, 'Dropping agent annotation, the agent must be a plain object.')
        } finally {
          logger.warn.restore()
        }
      })

      it('does not break spans in the block when the agent cannot be read', () => {
        const agent = { version: '1.0.0' }
        Object.defineProperty(agent, 'instructions', { enumerable: true, get () { throw new Error('dynamic') } })

        const result = llmobs.annotationContext({ agent }, () => {
          return llmobs.trace({ kind: 'agent', name: 'agent' }, agentSpan => {
            assert.strictEqual(tagsOf(agentSpan)[MANIFEST], undefined)
            return 'ran'
          })
        })

        assert.strictEqual(result, 'ran')
      })

      for (const agents of [5, 'x', { version: '1.0.0' }, [{ manifest: { name: 'forged' } }]]) {
        it(`ignores a caller option named agents (${JSON.stringify(agents)})`, () => {
          llmobs.annotationContext({ agents }, () => {
            llmobs.trace({ kind: 'agent', name: 'agent' }, agentSpan => {
              assert.strictEqual(tagsOf(agentSpan)[MANIFEST], undefined)
            })
          })
        })
      }

      it('emits the declared version over a user tag on the agent and its children, not on spans outside it', () => {
        llmobs.annotationContext({ tags: { agent_version: 'from_tags' }, agent: { version: 'from_agent' } }, () => {
          llmobs.trace({ kind: 'workflow', name: 'workflow' }, () => {})
          llmobs.trace({ kind: 'agent', name: 'agent' }, () => {
            llmobs.trace({ kind: 'tool', name: 'tool' }, () => {})
          })
        })

        assert.strictEqual(emittedEvent('agent').tags.agent_version, 'from_agent')
        assert.strictEqual(emittedEvent('tool').tags.agent_version, 'from_agent')
        assert.notStrictEqual(emittedEvent('tool').tags.agent_version, 'from_tags')
        assert.strictEqual(emittedEvent('workflow').tags.agent_version, 'from_tags')
      })

      it('does not write annotations into the context tags object', () => {
        const tags = { team: 'ml' }
        llmobs.annotationContext({ tags }, () => {
          llmobs.trace({ kind: 'agent', name: 'first' }, () => {
            llmobs.annotate({ tags: { step: 'one' } })
          })
          llmobs.trace({ kind: 'agent', name: 'second' }, second => {
            assert.deepStrictEqual(tagsOf(second)['_ml_obs.tags'], { team: 'ml' })
          })
        })

        assert.deepStrictEqual(tags, { team: 'ml' })
      })

      it('does not break spans in the block when the context tags cannot be read', () => {
        const tags = new Proxy({}, { ownKeys () { throw new Error('dynamic') } })
        const pluginTagger = createPluginTagger()

        const result = llmobs.annotationContext({ tags }, () => {
          return llmobs.trace({ kind: 'workflow', name: 'workflow' }, workflow => {
            const span = tracer._tracer.startSpan('plugin.agent', { childOf: workflow })
            pluginTagger.registerLLMObsSpan(span, { kind: 'agent', parent: workflow, integration: 'test' })
            assert.strictEqual(tagsOf(span)['_ml_obs.tags'], undefined)
            span.finish()
            return 'ran'
          })
        })

        assert.strictEqual(result, 'ran')
      })

      it('keeps other context options', () => {
        llmobs.annotationContext({ name: 'renamed', tags: { team: 'ml' }, agent: { version: '1.0.0' } }, () => {
          llmobs.trace({ kind: 'agent', name: 'agent' }, agentSpan => {
            assertObjectContains(tagsOf(agentSpan), {
              '_ml_obs.name': 'renamed',
              '_ml_obs.tags': { team: 'ml' },
              [VERSION]: '1.0.0',
            })
          })
        })
      })

      it('declares an integration agent span in the block', () => {
        const pluginTagger = createPluginTagger()
        llmobs.annotationContext({ agent: { name: 'travel_desk' } }, () => {
          llmobs.trace({ kind: 'workflow', name: 'workflow' }, workflow => {
            const span = tracer._tracer.startSpan('claude_agent_sdk.query', { childOf: workflow })
            pluginTagger.registerLLMObsSpan(span, { kind: 'agent', parent: workflow, integration: 'test' })
            assert.deepStrictEqual(tagsOf(span)[MANIFEST], { name: 'travel_desk' })
            span.finish()
          })
        })
      })

      it('reports the version on integration llm and tool spans under a versioned agent', () => {
        const pluginTagger = createPluginTagger()
        llmobs.trace({ kind: 'agent', name: 'agent', version: '1.0.0' }, agent => {
          for (const kind of ['llm', 'tool']) {
            const span = tracer._tracer.startSpan(`plugin.${kind}`, { childOf: agent })
            pluginTagger.registerLLMObsSpan(span, { kind, parent: agent, integration: 'test' })
            span.finish()
          }
        })

        assert.strictEqual(emittedEvent('plugin.llm').tags.agent_version, '1.0.0')
        assert.strictEqual(emittedEvent('plugin.tool').tags.agent_version, '1.0.0')
      })

      it('reports the context version on the llm and tool spans of an integration agent', () => {
        const pluginTagger = createPluginTagger()
        llmobs.annotationContext({ agent: { version: '1.0.0' } }, () => {
          llmobs.trace({ kind: 'workflow', name: 'workflow' }, workflow => {
            const agent = tracer._tracer.startSpan('claude_agent_sdk.query', { childOf: workflow })
            pluginTagger.registerLLMObsSpan(agent, { kind: 'agent', parent: workflow, integration: 'test' })
            for (const kind of ['llm', 'tool']) {
              const span = tracer._tracer.startSpan(`plugin.${kind}`, { childOf: agent })
              pluginTagger.registerLLMObsSpan(span, { kind, parent: agent, integration: 'test' })
              span.finish()
            }
            agent.finish()
          })
        })

        for (const name of ['claude_agent_sdk.query', 'plugin.llm', 'plugin.tool']) {
          assert.strictEqual(emittedEvent(name).tags.agent_version, '1.0.0', name)
        }
      })

      it('emits the context declaration on a span promoted to an agent after registration', () => {
        const pluginTagger = createPluginTagger()
        llmobs.annotationContext({ agent: { version: '1.0.0', name: 'travel_desk' } }, () => {
          llmobs.trace({ kind: 'agent', name: 'query' }, query => {
            const span = tracer._tracer.startSpan('Agent (subagent)', { childOf: query })
            pluginTagger.registerLLMObsSpan(span, { kind: 'tool', parent: query, integration: 'test' })
            pluginTagger.changeKind(span, 'agent')
            span.finish()
          })
        })

        const event = emittedEvent('Agent (subagent)')
        assert.strictEqual(event.tags.agent_version, '1.0.0')
        assert.deepStrictEqual(event.meta.metadata._dd.agent_manifest, { framework: 'manual', name: 'travel_desk' })
      })
    })
  })

  it('annotates toolDefinitions if present', () => {
    const toolDefinitions = [
      { name: 'get_weather', description: 'Gets the weather', schema: { type: 'object' }, version: '1.0' },
      { name: 'get_time' },
    ]

    llmobs.trace({ kind: 'llm', name: 'test' }, span => {
      llmobs.annotate({ toolDefinitions })
      assert.deepStrictEqual(LLMObsTagger.tagMap.get(span)['_ml_obs.meta.tool_definitions'], toolDefinitions)
    })
  })

  it('rejects non array toolDefinitions', () => {
    llmobs.trace({ kind: 'llm', name: 'test' }, span => {
      assert.throws(() => llmobs.annotate({ toolDefinitions: 'not an array' }))
    })
  })

  it('rejects empty toolDefinitions array', () => {
    llmobs.trace({ kind: 'llm', name: 'test' }, span => {
      assert.throws(() => llmobs.annotate({ toolDefinitions: [] }))
    })
  })

  describe('exportSpan', () => {
    it('throws if no span is provided', () => {
      assert.throws(() => llmobs.exportSpan())
    })

    it('throws if the provided span is not an LLMObs span', () => {
      tracer.trace('test', span => {
        assert.throws(() => llmobs.exportSpan(span))
      })
    })

    it('uses the provided span', () => {
      llmobs.trace({ kind: 'workflow', name: 'test' }, span => {
        const spanCtx = llmobs.exportSpan(span)

        const traceId = LLMObsTagger.tagMap.get(span)['_ml_obs.trace_id']
        const spanId = span.context().toSpanId()

        assert.deepStrictEqual(spanCtx, { traceId, spanId })
      })
    })

    it('uses the active span in an llmobs scope', () => {
      llmobs.trace({ kind: 'workflow', name: 'test' }, span => {
        const spanCtx = llmobs.exportSpan()

        const traceId = LLMObsTagger.tagMap.get(span)['_ml_obs.trace_id']
        const spanId = span.context().toSpanId()

        assert.deepStrictEqual(spanCtx, { traceId, spanId })
      })
    })

    it('uses the active span in an apm scope', () => {
      llmobs.trace({ kind: 'workflow', name: 'test' }, llmobsSpan => {
        tracer.trace('apmSpan', () => {
          const spanCtx = llmobs.exportSpan()

          const traceId = LLMObsTagger.tagMap.get(llmobsSpan)['_ml_obs.trace_id']
          const spanId = llmobsSpan.context().toSpanId()

          assert.deepStrictEqual(spanCtx, { traceId, spanId })
        })
      })
    })
  })

  describe('submitEvaluation', () => {
    let spanCtx
    let originalApiKey

    before(() => {
      originalApiKey = tracer._tracer._config.DD_API_KEY
      tracer._tracer._config.DD_API_KEY = 'test'
    })

    beforeEach(() => {
      spanCtx = {
        traceId: '1234',
        spanId: '5678',
      }
    })

    after(() => {
      tracer._tracer._config.DD_API_KEY = originalApiKey
    })

    it('does not submit an evaluation if llmobs is disabled', () => {
      tracer._tracer._config.llmobs.DD_LLMOBS_ENABLED = false
      llmobs.submitEvaluation()

      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)

      tracer._tracer._config.llmobs.DD_LLMOBS_ENABLED = true
    })

    it('throws for an invalid span context', () => {
      const invalid = {}

      assert.throws(() => llmobs.submitEvaluation(invalid, {}))
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for a missing mlApp', () => {
      const mlApp = tracer._tracer._config.llmobs.DD_LLMOBS_ML_APP
      delete tracer._tracer._config.llmobs.DD_LLMOBS_ML_APP

      assert.throws(() => llmobs.submitEvaluation(spanCtx))
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)

      tracer._tracer._config.llmobs.DD_LLMOBS_ML_APP = mlApp
    })

    it('throws for an invalid timestamp', () => {
      assert.throws(() => {
        llmobs.submitEvaluation(spanCtx, {
          mlApp: 'test',
          timestampMs: 'invalid',
        })
      })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for a missing label', () => {
      assert.throws(() => {
        llmobs.submitEvaluation(spanCtx, {
          mlApp: 'test',
          timestampMs: 1234,
        })
      })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('sends a non-string label as-is', () => {
      llmobs.submitEvaluation(spanCtx, {
        mlApp: 'test',
        timestampMs: 1234,
        label: 1234,
        metricType: 'score',
        value: 0.6,
      })

      assert.strictEqual(LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0].label, 1234)
    })

    it('throws for non-object tags', () => {
      assert.throws(() => {
        llmobs.submitEvaluation(spanCtx, {
          mlApp: 'test',
          timestampMs: 1234,
          label: 'test',
          metricType: 'score',
          value: 0.6,
          tags: 'host',
        })
      }, { message: 'Failed to parse tags. Tags for evaluation metrics must be strings' })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for a tag value that cannot be coerced to a string', () => {
      assert.throws(() => {
        llmobs.submitEvaluation(spanCtx, {
          mlApp: 'test',
          timestampMs: 1234,
          label: 'test',
          metricType: 'score',
          value: 0.6,
          tags: { host: Object.create(null) },
        })
      }, { message: 'Failed to parse tags. Tags for evaluation metrics must be strings' })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('serializes nullish tag values', () => {
      llmobs.submitEvaluation(spanCtx, {
        mlApp: 'test',
        timestampMs: 1234,
        label: 'test',
        metricType: 'score',
        value: 0.6,
        tags: { host: null, port: undefined },
      })

      assert.deepStrictEqual(
        LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0].tags,
        [`ddtrace.version:${tracerVersion}`, 'ml_app:test', 'host:null', 'port:undefined']
      )
    })

    it('coerces non-string tag values', () => {
      llmobs.submitEvaluation(spanCtx, {
        mlApp: 'test',
        timestampMs: 1234,
        label: 'test',
        metricType: 'score',
        value: 0.6,
        tags: { port: 8126 },
      })

      assert.deepStrictEqual(
        LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0].tags,
        [`ddtrace.version:${tracerVersion}`, 'ml_app:test', 'port:8126']
      )
    })

    it('throws for an invalid metric type', () => {
      assert.throws(() => {
        llmobs.submitEvaluation(spanCtx, {
          mlApp: 'test',
          timestampMs: 1234,
          label: 'test',
          metricType: 'invalid',
        })
      })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for a mismatched value for a categorical metric', () => {
      assert.throws(() => {
        llmobs.submitEvaluation(spanCtx, {
          mlApp: 'test',
          timestampMs: 1234,
          label: 'test',
          metricType: 'categorical',
          value: 1,
        })
      })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for a mismatched value for a score metric', () => {
      assert.throws(() => {
        llmobs.submitEvaluation(spanCtx, {
          mlApp: 'test',
          timestampMs: 1234,
          label: 'test',
          metricType: 'score',
          value: 'string',
        })
      })

      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('submits an evaluation metric', () => {
      llmobs.submitEvaluation(spanCtx, {
        mlApp: 'test',
        timestampMs: 1234,
        label: 'test',
        metricType: 'score',
        value: 0.6,
        tags: {
          host: 'localhost',
        },
      })

      assert.deepStrictEqual(LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0], {
        event_kind: 'evaluation',
        join_on: {
          span: {
            trace_id: spanCtx.traceId,
            span_id: spanCtx.spanId,
          },
        },
        ml_app: 'test',
        timestamp_ms: 1234,
        label: 'test',
        metric_type: 'score',
        score_value: 0.6,
        tags: [`ddtrace.version:${tracerVersion}`, 'ml_app:test', 'host:localhost'],
      })
    })

    it('sets `categorical_value` for categorical metrics', () => {
      llmobs.submitEvaluation(spanCtx, {
        mlApp: 'test',
        timestampMs: 1234,
        label: 'test',
        metricType: 'categorical',
        value: 'foo',
        tags: {
          host: 'localhost',
        },
      })

      assert.ok('categorical_value' in LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0])
      assert.strictEqual(LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0].categorical_value, 'foo')
    })

    describe('with no timestamp provided', () => {
      let prevTime

      before(() => {
        prevTime = clock.now
        clock.setSystemTime(1234)
      })

      after(() => {
        clock.setSystemTime(prevTime)
      })

      it('defaults to the current time', () => {
        llmobs.submitEvaluation(spanCtx, {
          mlApp: 'test',
          label: 'test',
          metricType: 'score',
          value: 0.6,
        })

        assert.ok('timestamp_ms' in LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0])
        assert.strictEqual(LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0].timestamp_ms, 1234)
      })
    })

    it('submits a boolean evaluation metric', () => {
      llmobs.submitEvaluation(spanCtx, {
        label: 'has_toxicity',
        metricType: 'boolean',
        value: true,
        timestampMs: 1234,
      })

      const evalMetric = LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0]

      assert.deepStrictEqual(evalMetric, {
        event_kind: 'evaluation',
        join_on: {
          span: {
            span_id: '5678',
            trace_id: '1234',
          },
        },
        label: 'has_toxicity',
        metric_type: 'boolean',
        ml_app: 'mlApp',
        boolean_value: true,
        timestamp_ms: 1234,
        tags: [`ddtrace.version:${tracerVersion}`, 'ml_app:mlApp'],
      })
    })

    it('throws an error when submitting a non-boolean boolean evaluation metric', () => {
      assert.throws(() => llmobs.submitEvaluation(spanCtx, {
        label: 'has_toxicity',
        metricType: 'boolean',
        value: 'it is super toxic!',
      }), { message: 'value must be a boolean for a boolean metric' })
    })

    it('submits a json evaluation metric', () => {
      llmobs.submitEvaluation(spanCtx, {
        label: 'has_toxicity',
        metricType: 'json',
        value: { f1: 0.8, recall: 1, precision: 0.5 },
        timestampMs: 1234,
      })

      const evalMetric = LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0]

      assert.deepStrictEqual(evalMetric, {
        event_kind: 'evaluation',
        join_on: {
          span: {
            span_id: '5678',
            trace_id: '1234',
          },
        },
        label: 'has_toxicity',
        metric_type: 'json',
        ml_app: 'mlApp',
        json_value: { f1: 0.8, recall: 1, precision: 0.5 },
        timestamp_ms: 1234,
        tags: [`ddtrace.version:${tracerVersion}`, 'ml_app:mlApp'],
      })
    })

    it('throws an error when submitting a non-JSON object json evaluation metric', () => {
      assert.throws(() => llmobs.submitEvaluation(spanCtx, {
        label: 'has_toxicity',
        metricType: 'json',
        value: 'it is super toxic!',
      }), { message: 'value must be a JSON object for a json metric' })
    })

    it('submits an enriched evaluation metric', () => {
      llmobs.submitEvaluation(spanCtx, {
        mlApp: 'test',
        timestampMs: 1234,
        label: 'toxic',
        metricType: 'score',
        value: 0.6,
        reasoning: 'this input is toxic',
        assessment: 'fail',
        metadata: { some: 'details' },
        tags: {
          host: 'localhost',
        },
      })

      assert.deepStrictEqual(LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0], {
        event_kind: 'evaluation',
        join_on: {
          span: {
            span_id: spanCtx.spanId,
            trace_id: spanCtx.traceId,
          },
        },
        ml_app: 'test',
        timestamp_ms: 1234,
        label: 'toxic',
        metric_type: 'score',
        score_value: 0.6,
        tags: [`ddtrace.version:${tracerVersion}`, 'ml_app:test', 'host:localhost'],
        reasoning: 'this input is toxic',
        assessment: 'fail',
        metadata: { some: 'details' },
      })
    })

    it('throws an error when submitting a non-string reasoning', () => {
      assert.throws(() => llmobs.submitEvaluation(spanCtx, {
        label: 'has_toxicity',
        metricType: 'boolean',
        value: true,
        reasoning: 1,
      }), { message: 'reasoning must be a string' })
    })

    it('throws an error when submitting a non pass/fail assessment', () => {
      assert.throws(() => llmobs.submitEvaluation(spanCtx, {
        label: 'has_toxicity',
        metricType: 'boolean',
        value: true,
        assessment: 'correct',
      }), { message: 'assessment must be pass or fail' })
    })

    it('throws an error when submitting an non JSON object metadata', () => {
      assert.throws(() => llmobs.submitEvaluation(spanCtx, {
        label: 'has_toxicity',
        metricType: 'boolean',
        value: true,
        metadata: 'some metadata',
      }), { message: 'metadata must be a JSON object' })
    })

    describe('with DD_TRACE_OTEL_ENABLED set', () => {
      let otelLLMObs

      before(() => {
        // DD_TRACE_OTEL_ENABLED is a launch-time env var captured when `Config` is built.
        // Build a fresh config with the env set, then wire up a sibling LLMObs SDK that uses it.
        // The outer `llmobs` is already enabled and its writers are already subscribed to the
        // channels, so we only need this SDK to hold a config that reports `enabled` and has
        // `DD_TRACE_OTEL_ENABLED` set - no extra enable()/disable() calls (which would trigger
        // flush() on the spied writer and pollute unrelated tests).
        process.env.DD_TRACE_OTEL_ENABLED = 'true'
        const config = getConfigFresh({ llmobs: { mlApp: 'mlApp', agentlessEnabled: false } })
        delete process.env.DD_TRACE_OTEL_ENABLED
        config.llmobs.DD_LLMOBS_ENABLED = true
        otelLLMObs = new LLMObsSDK(tracer._tracer, llmobsLifecycle, config)
      })

      it('adds source:otel tag', () => {
        otelLLMObs.submitEvaluation(spanCtx, {
          mlApp: 'test',
          timestampMs: 1234,
          label: 'test',
          metricType: 'score',
          value: 0.6,
        })

        const evalMetric = LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0]
        assert.ok(evalMetric.tags.includes('source:otel'), 'Expected source:otel tag to be present')
      })
    })
  })

  describe('submitFeedback', () => {
    let submitter

    beforeEach(() => {
      submitter = { id: 'user-1', type: 'user' }
    })

    it('throws when no target is provided', () => {
      assert.throws(() => llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'boolean',
        value: true,
        submitter,
      }), {
        message: 'Exactly one of `span`, `spanId`, `traceId`, `sessionId` or `feedbackJoinKey` ' +
          'must be specified to submit feedback.',
      })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws when two targets are provided', () => {
      assert.throws(() => llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'boolean',
        value: true,
        submitter,
        spanId: '5678',
        sessionId: 'session-1',
      }), {
        message: 'Exactly one of `span`, `spanId`, `traceId`, `sessionId` or `feedbackJoinKey` ' +
          'must be specified to submit feedback.',
      })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    // An odd target count is what a parity check (`^`) would wrongly accept.
    it('throws when three targets are provided', () => {
      assert.throws(() => llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'boolean',
        value: true,
        submitter,
        spanId: '5678',
        traceId: '1234',
        sessionId: 'session-1',
      }), {
        message: 'Exactly one of `span`, `spanId`, `traceId`, `sessionId` or `feedbackJoinKey` ' +
          'must be specified to submit feedback.',
      })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for a span without a spanId', () => {
      assert.throws(() => llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'boolean',
        value: true,
        submitter,
        span: { traceId: '1234' },
      }), {
        name: 'TypeError',
        message: '`span` must be an object containing a non-empty string spanId. ' +
          '`llmobs.exportSpan()` can be used to generate this object from a given span.',
      })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for an empty target', () => {
      assert.throws(() => llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'boolean',
        value: true,
        submitter,
        sessionId: '',
      }), { name: 'TypeError', message: '`sessionId` must be a non-empty string' })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for a non-string target', () => {
      assert.throws(() => llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'boolean',
        value: true,
        submitter,
        traceId: 1234,
      }), { name: 'TypeError', message: '`traceId` must be a non-empty string' })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for a missing submitter', () => {
      assert.throws(() => llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'boolean',
        value: true,
        spanId: '5678',
      }), { name: 'TypeError', message: 'submitter must be an object containing a non-empty string id' })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for a submitter without an id', () => {
      assert.throws(() => llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'boolean',
        value: true,
        submitter: { type: 'user' },
        spanId: '5678',
      }), { name: 'TypeError', message: 'submitter must be an object containing a non-empty string id' })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for a non-string submitter type', () => {
      assert.throws(() => llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'boolean',
        value: true,
        submitter: { id: 'user-1', type: 1 },
        spanId: '5678',
      }), { name: 'TypeError', message: 'submitter.type must be a string' })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for an invalid timestamp', () => {
      assert.throws(() => llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'boolean',
        value: true,
        submitter,
        spanId: '5678',
        timestampMs: 'invalid',
      }), { message: 'timestampMs must be a non-negative integer. Feedback data will not be sent' })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for a missing label', () => {
      assert.throws(() => llmobs.submitFeedback({
        metricType: 'boolean',
        value: true,
        submitter,
        spanId: '5678',
      }), { message: 'label must be the specified name of the feedback metric' })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for a dotted label', () => {
      assert.throws(() => llmobs.submitFeedback({
        label: 'thumbs.up',
        metricType: 'boolean',
        value: true,
        submitter,
        spanId: '5678',
      }), { message: 'label value must not contain a "."' })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('sends a non-string label as a string', () => {
      llmobs.submitFeedback({
        label: 1234,
        metricType: 'boolean',
        value: true,
        submitter,
        spanId: '5678',
        timestampMs: 1234,
      })

      assert.strictEqual(LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0].label, '1234')
    })

    it('throws for non-object tags', () => {
      assert.throws(() => llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'boolean',
        value: true,
        submitter,
        spanId: '5678',
        tags: ['host'],
      }), { message: 'Failed to parse tags. Tags for feedback metrics must be strings' })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for a tag value that cannot be coerced to a string', () => {
      assert.throws(() => llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'boolean',
        value: true,
        submitter,
        spanId: '5678',
        tags: { host: Object.create(null) },
      }), { message: 'Failed to parse tags. Tags for feedback metrics must be strings' })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('serializes nullish tag values', () => {
      llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'boolean',
        value: true,
        submitter,
        spanId: '5678',
        timestampMs: 1234,
        tags: { host: null, port: undefined },
      })

      assert.deepStrictEqual(
        LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0].tags,
        [`ddtrace.version:${tracerVersion}`, 'ml_app:mlApp', 'host:null', 'port:undefined']
      )
    })

    it('throws for an invalid metric type', () => {
      assert.throws(() => llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'invalid',
        value: true,
        submitter,
        spanId: '5678',
      }), { message: 'metricType must be one of "categorical", "score", "boolean", "json" or "text"' })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for a mismatched value for a text metric', () => {
      assert.throws(() => llmobs.submitFeedback({
        label: 'comment',
        metricType: 'text',
        value: 1,
        submitter,
        spanId: '5678',
      }), { message: 'value must be a string for a text metric' })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for a mismatched value for a score metric', () => {
      assert.throws(() => llmobs.submitFeedback({
        label: 'rating',
        metricType: 'score',
        value: 'good',
        submitter,
        spanId: '5678',
      }), { message: 'value must be a number for a score metric.' })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for a non pass/fail assessment', () => {
      assert.throws(() => llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'boolean',
        value: true,
        submitter,
        spanId: '5678',
        assessment: 'correct',
      }), { message: 'assessment must be pass or fail' })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('throws for a non-string reasoning', () => {
      assert.throws(() => llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'boolean',
        value: true,
        submitter,
        spanId: '5678',
        reasoning: 1,
      }), { message: 'reasoning must be a string' })
      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
    })

    it('submits feedback for a span id', () => {
      llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'boolean',
        value: true,
        submitter,
        spanId: '5678',
        mlApp: 'test',
        timestampMs: 1234,
        tags: { host: 'localhost' },
      })

      assert.deepStrictEqual(LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0], {
        event_kind: 'feedback',
        span_id: '5678',
        label: 'thumbs_up',
        metric_type: 'boolean',
        ml_app: 'test',
        boolean_value: true,
        timestamp_ms: 1234,
        tags: [`ddtrace.version:${tracerVersion}`, 'ml_app:test', 'host:localhost'],
        submitter: { id: 'user-1', type: 'user' },
      })
    })

    it('submits feedback for an exported span, using its span id only', () => {
      llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'boolean',
        value: true,
        submitter,
        span: { traceId: '1234', spanId: '5678' },
        timestampMs: 1234,
      })

      assert.deepStrictEqual(LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0], {
        event_kind: 'feedback',
        span_id: '5678',
        label: 'thumbs_up',
        metric_type: 'boolean',
        ml_app: 'mlApp',
        boolean_value: true,
        timestamp_ms: 1234,
        tags: [`ddtrace.version:${tracerVersion}`, 'ml_app:mlApp'],
        submitter: { id: 'user-1', type: 'user' },
      })
    })

    it('omits the submitter type when not provided', () => {
      llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'boolean',
        value: true,
        submitter: { id: 'user-1' },
        spanId: '5678',
        timestampMs: 1234,
      })

      assert.deepStrictEqual(
        LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0].submitter,
        { id: 'user-1' }
      )
    })

    it('submits enriched text feedback for a feedback join key', () => {
      llmobs.submitFeedback({
        label: 'comment',
        metricType: 'text',
        value: 'this answer was helpful',
        submitter,
        feedbackJoinKey: 'my-join-key',
        timestampMs: 1234,
        assessment: 'pass',
        reasoning: 'the user was satisfied',
      })

      assert.deepStrictEqual(LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0], {
        event_kind: 'feedback',
        feedback_join_key: 'my-join-key',
        label: 'comment',
        metric_type: 'text',
        ml_app: 'mlApp',
        text_value: 'this answer was helpful',
        timestamp_ms: 1234,
        tags: [`ddtrace.version:${tracerVersion}`, 'ml_app:mlApp'],
        submitter: { id: 'user-1', type: 'user' },
        assessment: 'pass',
        reasoning: 'the user was satisfied',
      })
    })

    it('submits feedback for a trace id', () => {
      llmobs.submitFeedback({
        label: 'rating',
        metricType: 'score',
        value: 0.5,
        submitter,
        traceId: '1234',
        timestampMs: 1234,
      })

      const feedback = LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0]
      assert.strictEqual(feedback.trace_id, '1234')
      assert.strictEqual(feedback.score_value, 0.5)
      assert.ok(!('span_id' in feedback))
    })

    it('submits feedback for a session id', () => {
      llmobs.submitFeedback({
        label: 'thumbs_up',
        metricType: 'categorical',
        value: 'up',
        submitter,
        sessionId: 'session-1',
        timestampMs: 1234,
      })

      const feedback = LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0]
      assert.strictEqual(feedback.session_id, 'session-1')
      assert.strictEqual(feedback.categorical_value, 'up')
    })

    describe('with no timestamp provided', () => {
      let prevTime

      before(() => {
        prevTime = clock.now
        clock.setSystemTime(1234)
      })

      after(() => {
        clock.setSystemTime(prevTime)
      })

      it('defaults to the current time', () => {
        llmobs.submitFeedback({
          label: 'thumbs_up',
          metricType: 'boolean',
          value: true,
          submitter,
          spanId: '5678',
        })

        assert.strictEqual(LLMObsEvalMetricsWriter.prototype.append.getCall(0).args[0].timestamp_ms, 1234)
      })
    })

    describe('with no mlApp configured', () => {
      let mlApp

      before(() => {
        mlApp = tracer._tracer._config.llmobs.DD_LLMOBS_ML_APP
        delete tracer._tracer._config.llmobs.DD_LLMOBS_ML_APP
      })

      after(() => {
        tracer._tracer._config.llmobs.DD_LLMOBS_ML_APP = mlApp
      })

      it('throws', () => {
        assert.throws(() => llmobs.submitFeedback({
          label: 'thumbs_up',
          metricType: 'boolean',
          value: true,
          submitter,
          spanId: '5678',
        }), { message: 'ML App name is required for sending feedback. Feedback data will not be sent.' })
        sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
      })
    })

    describe('with llmobs disabled', () => {
      before(() => {
        tracer._tracer._config.llmobs.DD_LLMOBS_ENABLED = false
      })

      after(() => {
        tracer._tracer._config.llmobs.DD_LLMOBS_ENABLED = true
      })

      it('does not submit feedback', () => {
        llmobs.submitFeedback()

        sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.append)
      })
    })
  })

  describe('flush', () => {
    it('does not flush if llmobs is disabled', () => {
      tracer._tracer._config.llmobs.DD_LLMOBS_ENABLED = false
      llmobs.flush()

      sinon.assert.notCalled(LLMObsEvalMetricsWriter.prototype.flush)
      sinon.assert.notCalled(LLMObsSpanWriter.prototype.flush)
      sinon.assert.notCalled(tracer._tracer.flushAll)
      tracer._tracer._config.llmobs.DD_LLMOBS_ENABLED = true
    })

    it('flushes the LLMObs writers before the APM exporter', () => {
      llmobs.flush()

      sinon.assert.calledOnce(LLMObsEvalMetricsWriter.prototype.flush)
      sinon.assert.calledOnce(LLMObsSpanWriter.prototype.flush)
      sinon.assert.calledOnce(tracer._tracer.flushAll)
      sinon.assert.callOrder(
        LLMObsSpanWriter.prototype.flush,
        LLMObsEvalMetricsWriter.prototype.flush,
        tracer._tracer.flushAll
      )
    })

    it('flushes the APM exporter if an LLMObs writer throws', () => {
      LLMObsEvalMetricsWriter.prototype.flush.throws(new Error('boom'))

      llmobs.flush()

      sinon.assert.calledOnce(tracer._tracer.flushAll)
    })
  })

  describe('gen_ai APM attributes', () => {
    const ALL_TOKEN_METRICS = {
      input_tokens: 10,
      output_tokens: 20,
      total_tokens: 30,
      cache_read_input_tokens: 4,
      cache_write_input_tokens: 5,
      reasoning_output_tokens: 6,
    }

    function apmTags (span) {
      return span.context().getTags()
    }

    it('emits every scalar on an llm span', () => {
      let span
      llmobs.trace(
        { kind: 'llm', name: 'myLLM', modelName: 'gpt-4', modelProvider: 'OpenAI', sessionId: 'sess-1' },
        _span => {
          span = _span
          llmobs.annotate(span, { metrics: ALL_TOKEN_METRICS })
        }
      )

      assertObjectContains(apmTags(span), {
        'gen_ai.operation.name': 'llm',
        'gen_ai.request.model': 'gpt-4',
        'gen_ai.provider.name': 'openai',
        'gen_ai.application.name': 'mlApp',
        'gen_ai.conversation.id': 'sess-1',
        'gen_ai.usage.input_tokens': 10,
        'gen_ai.usage.output_tokens': 20,
        'gen_ai.usage.total_tokens': 30,
        'gen_ai.usage.cache_read_input_tokens': 4,
        'gen_ai.usage.cache_write_input_tokens': 5,
        'gen_ai.usage.reasoning_output_tokens': 6,
        '_dd.llmobs.artificial_gen_ai_tags': 'true',
      })
    })

    it('falls back to the custom model and provider on an llm span without them', () => {
      let span
      llmobs.trace({ kind: 'llm', name: 'myLLM' }, _span => {
        span = _span
      })

      assertObjectContains(apmTags(span), {
        'gen_ai.request.model': 'custom',
        'gen_ai.provider.name': 'custom',
      })
    })

    it('keeps annotated model fields on a non-model-backed kind', () => {
      let span
      llmobs.trace({ kind: 'agent', name: 'myAgent', modelName: 'gpt-4o', modelProvider: 'OpenAI' }, _span => {
        span = _span
      })

      assertObjectContains(apmTags(span), {
        'gen_ai.operation.name': 'agent',
        'gen_ai.request.model': 'gpt-4o',
        'gen_ai.provider.name': 'openai',
      })
    })

    it('omits token usage and model on a workflow span', () => {
      let span
      llmobs.trace({ kind: 'workflow', name: 'myWorkflow' }, _span => {
        span = _span
        llmobs.annotate(span, { metrics: ALL_TOKEN_METRICS })
      })

      const tags = apmTags(span)
      assert.strictEqual(tags['gen_ai.operation.name'], 'workflow')
      assert.strictEqual(tags['gen_ai.request.model'], undefined)
      assert.strictEqual(tags['gen_ai.provider.name'], undefined)
      for (const key of Object.keys(ALL_TOKEN_METRICS)) {
        assert.strictEqual(tags[`gen_ai.usage.${key}`], undefined)
      }
      assert.strictEqual(tags['_dd.llmobs.artificial_gen_ai_tags'], 'true')
    })

    it('keeps the attributes when the user span processor drops the LLMObs event', () => {
      let span
      llmobs.registerProcessor(() => null)
      try {
        llmobs.trace({ kind: 'llm', name: 'myLLM', modelName: 'gpt-4', modelProvider: 'OpenAI' }, _span => {
          span = _span
        })
      } finally {
        llmobs.deregisterProcessor()
      }

      assertObjectContains(apmTags(span), {
        'gen_ai.operation.name': 'llm',
        'gen_ai.request.model': 'gpt-4',
        'gen_ai.provider.name': 'openai',
      })
    })

    it('does not emit anything for a span that is not an LLMObs span', () => {
      const span = tracer.startSpan('apm.only')
      span.finish()

      assert.strictEqual(apmTags(span)['gen_ai.operation.name'], undefined)
      assert.strictEqual(apmTags(span)['_dd.llmobs.artificial_gen_ai_tags'], undefined)
    })
  })

  describe('distributed', () => {
    it('adds the current llmobs span id and sampling decision to the injection context', () => {
      const carrier = { 'x-datadog-tags': '' }
      let parentId, span, traceId
      llmobs.trace({ kind: 'workflow', name: 'myWorkflow' }, _span => {
        span = _span
        parentId = span.context().toSpanId()
        traceId = LLMObsTagger.tagMap.get(span)['_ml_obs.trace_id']

        tracer.inject(span, 'text_map', carrier)
      })

      const wireTraceId = BigInt(`0x${traceId}`).toString(10)
      const propagatedLlmobsTags = []
      for (const tag of carrier['x-datadog-tags'].split(',')) {
        if (tag.startsWith('_dd.p.llmobs_')) propagatedLlmobsTags.push(tag)
      }

      assert.strictEqual(
        propagatedLlmobsTags.join(','),
        // eslint-disable-next-line @stylistic/max-len
        `_dd.p.llmobs_parent_id=${parentId},_dd.p.llmobs_ml_app=mlApp,_dd.p.llmobs_sr=1,_dd.p.llmobs_sd=1,_dd.p.llmobs_trace_id=${wireTraceId}`
      )
    })

    it('propagates the agent attribution when injecting from within an agent', () => {
      const carrier = { 'x-datadog-tags': '' }
      let agentId
      llmobs.trace({ kind: 'agent', name: 'my_agent' }, span => {
        agentId = span.context().toSpanId()
        tracer.inject(span, 'text_map', carrier)
      })

      const tags = carrier['x-datadog-tags']
      assert.ok(tags.includes(`_dd.p.llmobs_pagent_span_id=${agentId}`), tags)
      assert.ok(tags.includes('_dd.p.llmobs_pagent_name=my_agent'), tags)
    })

    it('inherits the agent attribution when injecting from a tool under an agent', () => {
      const carrier = { 'x-datadog-tags': '' }
      let agentId
      llmobs.trace({ kind: 'agent', name: 'my_agent' }, span => {
        agentId = span.context().toSpanId()
        llmobs.trace({ kind: 'tool', name: 'my_tool' }, toolSpan => {
          tracer.inject(toolSpan, 'text_map', carrier)
        })
      })

      const tags = carrier['x-datadog-tags']
      assert.ok(tags.includes(`_dd.p.llmobs_pagent_span_id=${agentId}`), tags)
      assert.ok(tags.includes('_dd.p.llmobs_pagent_name=my_agent'), tags)
    })

    it('does not propagate agent attribution when there is no agent in the chain', () => {
      const carrier = { 'x-datadog-tags': '' }
      llmobs.trace({ kind: 'workflow', name: 'my_workflow' }, span => {
        tracer.inject(span, 'text_map', carrier)
      })

      const tags = carrier['x-datadog-tags']
      assert.ok(!tags.includes('_dd.p.llmobs_pagent_span_id'), tags)
      assert.ok(!tags.includes('_dd.p.llmobs_pagent_name'), tags)
    })

    for (const [description, name] of [
      ['an agent name containing a comma', 'Researcher, v2'],
      ['a numeric agent name', 42],
      ['a boolean agent name', true],
      ['an object agent name', {}],
    ]) {
      it(`skips ${description} and still propagates the agent id`, () => {
        const agentCarrier = { 'x-datadog-tags': '' }
        const toolCarrier = { 'x-datadog-tags': '' }
        let agentId
        llmobs.trace({ kind: 'agent', name }, span => {
          agentId = span.context().toSpanId()
          tracer.inject(span, 'text_map', agentCarrier)
          llmobs.trace({ kind: 'tool', name: 'my_tool' }, toolSpan => {
            tracer.inject(toolSpan, 'text_map', toolCarrier)
          })
        })

        for (const carrier of [agentCarrier, toolCarrier]) {
          const tags = carrier['x-datadog-tags']
          assert.ok(tags.includes(`_dd.p.llmobs_pagent_span_id=${agentId}`), tags)
          assert.ok(tags.includes('_dd.p.llmobs_ml_app=mlApp'), tags)
          assert.ok(!tags.includes('_dd.p.llmobs_pagent_name'), tags)
        }
      })
    }

    it('propagates an agent name containing "=" (legal in tagset values)', () => {
      const carrier = { 'x-datadog-tags': '' }
      llmobs.trace({ kind: 'agent', name: 'model=gpt4' }, span => {
        tracer.inject(span, 'text_map', carrier)
      })

      const tags = carrier['x-datadog-tags']
      assert.ok(tags.includes('_dd.p.llmobs_pagent_name=model=gpt4'), tags)
    })

    it('strips stale upstream pagent entries when a local agent overrides them', () => {
      let agentId
      const carrier = {}
      llmobs.trace({ kind: 'agent', name: 'local_agent' }, span => {
        agentId = span.context().toSpanId()
        span.context()._trace.tags['_dd.p.llmobs_pagent_span_id'] = 'upstream_id'
        span.context()._trace.tags['_dd.p.llmobs_pagent_name'] = 'upstream_agent'
        tracer.inject(span, 'text_map', carrier)
      })

      const tags = carrier['x-datadog-tags']
      assert.ok(tags.includes(`_dd.p.llmobs_pagent_span_id=${agentId}`), tags)
      assert.ok(tags.includes('_dd.p.llmobs_pagent_name=local_agent'), tags)
      assert.ok(!tags.includes('upstream_id'), tags)
      assert.ok(!tags.includes('upstream_agent'), tags)
    })

    it('strips stale upstream pagent_name when local agent name is unsafe', () => {
      let agentId
      const carrier = {}
      llmobs.trace({ kind: 'agent', name: 'Researcher, v2' }, span => {
        agentId = span.context().toSpanId()
        span.context()._trace.tags['_dd.p.llmobs_pagent_span_id'] = 'upstream_id'
        span.context()._trace.tags['_dd.p.llmobs_pagent_name'] = 'upstream_agent'
        tracer.inject(span, 'text_map', carrier)
      })

      const tags = carrier['x-datadog-tags']
      assert.ok(tags.includes(`_dd.p.llmobs_pagent_span_id=${agentId}`), tags)
      assert.ok(!tags.includes('_dd.p.llmobs_pagent_name'), tags)
    })

    it('drops the name when the budget is too tight for the id entry', () => {
      const originalMax = tracer._tracer._config.DD_TRACE_X_DATADOG_TAGS_MAX_LENGTH
      const carrier = { 'x-datadog-tags': '' }

      llmobs.trace({ kind: 'agent', name: 'my_agent' }, span => {
        // First injection: measure the tags string length WITHOUT pagent entries.
        tracer.inject(span, 'text_map', carrier)
        const baseLength = carrier['x-datadog-tags']
          .split(',').filter(e => !e.startsWith('_dd.p.llmobs_pagent')).join(',').length

        // Second injection: budget allows the base tags but not the id entry (so name is also dropped).
        carrier['x-datadog-tags'] = ''
        tracer._tracer._config.DD_TRACE_X_DATADOG_TAGS_MAX_LENGTH = baseLength
        tracer.inject(span, 'text_map', carrier)
      })
      tracer._tracer._config.DD_TRACE_X_DATADOG_TAGS_MAX_LENGTH = originalMax

      const tags = carrier['x-datadog-tags']
      assert.ok(!tags.includes('_dd.p.llmobs_pagent_span_id'), tags)
      assert.ok(!tags.includes('_dd.p.llmobs_pagent_name'), tags)
    })
  })
})
