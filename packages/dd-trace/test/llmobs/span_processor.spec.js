'use strict'

const assert = require('node:assert/strict')
const { inspect } = require('node:util')

const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

const { AUTO_KEEP, AUTO_REJECT, USER_REJECT } = require('../../../../ext/priority')
const LLMObsTagger = require('../../src/llmobs/tagger')
const { assertObjectContains } = require('../../../../integration-tests/helpers')

describe('span processor', () => {
  let LLMObsSpanProcessor
  let processor
  let writer
  let exporter
  let LLMObsExporter
  let log
  let getEnvironmentVariable

  beforeEach(() => {
    writer = {
      append: sinon.stub(),
    }
    LLMObsExporter = class {}
    exporter = new LLMObsExporter()
    const setTagMap = LLMObsTagger.tagMap.set.bind(LLMObsTagger.tagMap)
    sinon.stub(LLMObsTagger.tagMap, 'set').callsFake((span, tags) => {
      span.tracer ??= () => ({ _exporter: exporter })
      return setTagMap(span, tags)
    })

    log = {
      warn: sinon.stub(),
      debug: sinon.stub(),
    }

    getEnvironmentVariable = sinon.stub()
    LLMObsSpanProcessor = proxyquire('../../src/llmobs/span_processor', {
      '../../../../package.json': { version: 'x.y.z' },
      '../exporters/llmobs': LLMObsExporter,
      '../log': log,
      '../config/helper': { getEnvironmentVariable },
    })

    processor = new LLMObsSpanProcessor({
      llmobs: { DD_LLMOBS_ENABLED: true },
      resource: {},
    })
    processor.setWriter(writer)
  })

  afterEach(() => {
    processor.destroy()
    sinon.restore()
  })

  describe('process', () => {
    let span

    it('should do nothing if llmobs is not enabled', () => {
      processor = new LLMObsSpanProcessor({ llmobs: { DD_LLMOBS_ENABLED: false } })

      processor.process(span)
    })

    it('should do nothing if the span is not an llm obs span', () => {
      span = { context: () => ({ _tags: {} }) }

      sinon.assert.notCalled(writer.append)
    })

    it('should format the span event for the writer', () => {
      span = {
        _name: 'test',
        _startTime: 0, // this is in ms, will be converted to ns
        _duration: 1, // this is in ms, will be converted to ns
        context () {
          return {
            _tags: {},
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' }, // should not use this
            toSpanId () { return '456' },
          }
        },
      }
      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'llm',
        '_ml_obs.meta.model_name': 'myModel',
        '_ml_obs.meta.model_provider': 'myProvider',
        '_ml_obs.meta.metadata': { foo: 'bar' },
        '_ml_obs.meta.ml_app': 'myApp',
        '_ml_obs.meta.input.messages': [{ role: 'user', content: 'hello' }],
        '_ml_obs.meta.output.messages': [{ role: 'assistant', content: 'world' }],
        '_ml_obs.llmobs_parent_id': '1234',
        '_ml_obs.sample_rate': '1',
        '_ml_obs.sampling_decision': '1',
        '_ml_obs.trace_id': 'mlob123',
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assert.deepStrictEqual(payload, {
        trace_id: 'mlob123',
        span_id: '456',
        parent_id: '1234',
        name: 'test',
        tags: [
          'version:',
          'env:',
          'service:',
          'source:integration',
          'ml_app:myApp',
          'ddtrace.version:x.y.z',
          'error:0',
          'language:javascript',
        ],
        start_ns: 0,
        duration: 1000000,
        status: 'ok',
        meta: {
          'span.kind': 'llm',
          model_name: 'myModel',
          model_provider: 'myprovider', // should be lowercase
          input: {
            messages: [{ role: 'user', content: 'hello' }],
          },
          output: {
            messages: [{ role: 'assistant', content: 'world' }],
          },
          metadata: { foo: 'bar' },
        },
        metrics: {},
        _dd: {
          trace_id: '123',
          span_id: '456',
          sample_rate: '1',
          sampling_decision: '1',
          apm_trace_id: '123',
        },
      })

      sinon.assert.calledOnce(writer.append)
    })

    it('marks spans with experiment_id tags as experiment-scoped', () => {
      span = {
        _name: 'experiment-row',
        _startTime: 0,
        _duration: 1,
        context () {
          return {
            _tags: {},
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }
      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'experiment',
        '_ml_obs.meta.ml_app': 'myApp',
        '_ml_obs.meta.input': { prompt: 'smoke test' },
        '_ml_obs.meta.output': {
          status: 'ok',
          count: 3,
          nested: { a: 1, b: [1, 2, 3] },
        },
        '_ml_obs.tags': { experiment_id: 'exp-1', run_id: 'run-1' },
        '_ml_obs.llmobs_parent_id': 'undefined',
        '_ml_obs.sample_rate': '1',
        '_ml_obs.sampling_decision': '1',
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assert.equal(payload._dd.scope, 'experiments')
      assert.ok(payload.tags.includes('experiment_id:exp-1'))
      assert.ok(payload.tags.includes('run_id:run-1'))
      assert.deepStrictEqual(payload.meta.input, { prompt: 'smoke test' })
      assert.deepStrictEqual(payload.meta.output, {
        status: 'ok',
        count: 3,
        nested: { a: 1, b: [1, 2, 3] },
      })
    })

    it('removes problematic fields from the metadata', () => {
      // problematic fields are circular references or bigints
      const metadata = {
        bigint: 1n,
        deep: {
          foo: 'bar',
        },
        bar: 'baz',
      }
      metadata.circular = metadata
      metadata.deep.circular = metadata.deep
      span = {
        context () {
          return {
            _tags: {},
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'llm',
        '_ml_obs.meta.metadata': metadata,
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assert.deepStrictEqual(payload.meta.metadata, {
        bar: 'baz',
        bigint: 'Unserializable value',
        circular: 'Unserializable value',
        deep: { foo: 'bar', circular: 'Unserializable value' },
      })
    })

    it('sets cost tags on span event metadata', () => {
      span = {
        _name: 'test',
        _startTime: 0,
        _duration: 1,
        context () {
          return {
            _tags: {},
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'llm',
        '_ml_obs.meta.model_name': 'myModel',
        '_ml_obs.meta.model_provider': 'myProvider',
        '_ml_obs.meta.metadata': { foo: 'bar' },
        '_ml_obs.meta.metadata._dd.cost_tags': ['team', 'feature'],
        '_ml_obs.meta.ml_app': 'myApp',
        '_ml_obs.llmobs_parent_id': '1234',
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assert.deepStrictEqual(payload.meta.metadata, {
        foo: 'bar',
        _dd: {
          cost_tags: ['team', 'feature'],
        },
      })
    })

    it('creates span event metadata for cost tags', () => {
      span = {
        _name: 'test',
        _startTime: 0,
        _duration: 1,
        context () {
          return {
            _tags: {},
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'llm',
        '_ml_obs.meta.metadata._dd.cost_tags': ['team', 'feature'],
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assert.deepStrictEqual(payload.meta.metadata, {
        _dd: {
          cost_tags: ['team', 'feature'],
        },
      })
    })

    describe('agent manifest', () => {
      function makeSpan (tags) {
        span = {
          _name: 'travel_desk_span',
          _startTime: 0,
          _duration: 1,
          context () {
            return {
              _tags: {},
              getTags () { return this._tags },
              getTag (key) { return this._tags[key] },
              setTag (key, value) { this._tags[key] = value },
              toTraceId () { return '123' },
              toSpanId () { return '456' },
            }
          },
        }
        LLMObsTagger.tagMap.set(span, { '_ml_obs.meta.span.kind': 'agent', ...tags })
        return span
      }

      it('emits the declared manifest under metadata._dd with the manual framework', () => {
        processor.process(makeSpan({
          '_ml_obs.meta.metadata': { foo: 'bar' },
          '_ml_obs.meta.metadata._dd.cost_tags': ['team'],
          '_ml_obs.meta.metadata._dd.agent_manifest': { name: 'travel_desk', model: 'gpt-4o' },
        }))
        const payload = writer.append.getCall(0).firstArg

        assert.deepStrictEqual(payload.meta.metadata, {
          foo: 'bar',
          _dd: {
            cost_tags: ['team'],
            agent_manifest: { framework: 'manual', name: 'travel_desk', model: 'gpt-4o' },
          },
        })
      })

      it('names the agent after the span when the manifest declares no name', () => {
        processor.process(makeSpan({
          '_ml_obs.meta.metadata._dd.agent_manifest': { instructions: 'Book travel.' },
        }))
        const payload = writer.append.getCall(0).firstArg

        assert.deepStrictEqual(payload.meta.metadata._dd.agent_manifest, {
          framework: 'manual',
          instructions: 'Book travel.',
          name: 'travel_desk_span',
        })
      })

      it('prefers the annotated span name over the APM span name', () => {
        processor.process(makeSpan({
          '_ml_obs.name': 'annotated_name',
          '_ml_obs.meta.metadata._dd.agent_manifest': { model: 'gpt-4o' },
        }))
        const payload = writer.append.getCall(0).firstArg

        assert.equal(payload.meta.metadata._dd.agent_manifest.name, 'annotated_name')
      })

      it('omits metadata when no manifest is declared', () => {
        processor.process(makeSpan({}))
        const payload = writer.append.getCall(0).firstArg

        assert.equal(payload.meta.metadata, undefined)
      })

      it('does not emit a manifest or version once the span is no longer an agent', () => {
        processor.process(makeSpan({
          '_ml_obs.meta.span.kind': 'workflow',
          '_ml_obs.agent_version': '1.0.0',
          '_ml_obs.meta.metadata._dd.agent_manifest': { model: 'gpt-4o' },
        }))
        const payload = writer.append.getCall(0).firstArg

        assert.equal(payload.meta.metadata, undefined)
        assert.ok(!payload.tags.some(tag => tag.startsWith('agent_version:')))
      })

      it('emits the version of the agent a non-agent span ran under', () => {
        processor.process(makeSpan({
          '_ml_obs.meta.span.kind': 'llm',
          '_ml_obs.parent_agent_version': '1.0.0',
          '_ml_obs.tags': { agent_version: 'from_tags' },
        }))
        const { tags } = writer.append.getCall(0).firstArg

        assert.ok(tags.includes('agent_version:1.0.0'))
        assert.ok(!tags.includes('agent_version:from_tags'))
      })

      it('emits the inherited version on an agent span without its own', () => {
        processor.process(makeSpan({ '_ml_obs.parent_agent_version': '1.0.0' }))
        const payload = writer.append.getCall(0).firstArg

        assert.ok(payload.tags.includes('agent_version:1.0.0'))
      })

      it('emits the declared version over a user tag of the same name', () => {
        processor.process(makeSpan({
          '_ml_obs.agent_version': '1.0.0',
          '_ml_obs.tags': { agent_version: 'from_tags' },
        }))
        const payload = writer.append.getCall(0).firstArg

        assert.ok(payload.tags.includes('agent_version:1.0.0'))
        assert.ok(!payload.tags.includes('agent_version:from_tags'))
      })
    })

    it('forwards tool definitions to the payload', () => {
      const toolDefinitions = [
        {
          name: 'get_weather',
          description: 'Get the weather for a city.',
          schema: { type: 'object', properties: { city: { type: 'string' } } },
        },
      ]

      span = {
        context () {
          return {
            _tags: {},
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'tool',
        '_ml_obs.meta.tool_definitions': toolDefinitions,
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assert.deepStrictEqual(payload.meta.tool_definitions, toolDefinitions)
    })

    function processToolIntent () {
      span = {
        context () {
          return {
            _tags: {},
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'tool',
        '_ml_obs.meta.intent': 'Check the weather',
        '_ml_obs.meta.input.value': 'Paris',
        '_ml_obs.meta.output.value': 'sunny',
      })

      processor.process(span)
      return writer.append.getCall(0).firstArg
    }

    it('forwards the intent to the payload', () => {
      const payload = processToolIntent()
      assert.strictEqual(payload.meta.intent, 'Check the weather')
    })

    it('passes the intent to a user processor and keeps it when unchanged', () => {
      let received
      processor.setUserSpanProcessor(span => {
        received = span.intent
        return span
      })

      const { meta } = processToolIntent()
      assert.strictEqual(received, 'Check the weather')
      assert.strictEqual(meta.intent, 'Check the weather')
    })

    for (const [how, change, expected] of [
      ['leaves alone', () => {}, 'Check the weather'],
      ['redacts', span => { span.intent = '[redacted]' }, '[redacted]'],
      ['sets to undefined', span => { span.intent = undefined }, undefined],
      ['deletes', span => { delete span.intent }, undefined],
    ]) {
      it(`sends the intent that a user processor ${how}`, () => {
        processor.setUserSpanProcessor(span => {
          change(span)
          return span
        })

        const { meta } = processToolIntent()
        assert.strictEqual(meta.intent, expected)
        assert.strictEqual(Object.hasOwn(meta, 'intent'), expected !== undefined)
      })
    }

    it('preserves existing span event metadata _dd fields when setting cost tags', () => {
      span = {
        _name: 'test',
        _startTime: 0,
        _duration: 1,
        context () {
          return {
            _tags: {},
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'llm',
        '_ml_obs.meta.metadata': {
          _dd: {
            existing: 'value',
          },
        },
        '_ml_obs.meta.metadata._dd.cost_tags': ['team', 'feature'],
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assert.deepStrictEqual(payload.meta.metadata, {
        _dd: {
          existing: 'value',
          cost_tags: ['team', 'feature'],
        },
      })
    })

    it('tags output documents for a retrieval span', () => {
      span = {
        context () {
          return {
            _tags: {},
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'retrieval',
        '_ml_obs.meta.output.documents': [{ text: 'hello', name: 'myDoc', id: '1', score: 0.6 }],
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assert.deepStrictEqual(payload.meta.output.documents, [{
        text: 'hello',
        name: 'myDoc',
        id: '1',
        score: 0.6,
      }])
    })

    it('tags input documents for an embedding span', () => {
      span = {
        context () {
          return {
            _tags: {},
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'embedding',
        '_ml_obs.meta.input.documents': [{ text: 'hello', name: 'myDoc', id: '1', score: 0.6 }],
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assert.deepStrictEqual(payload.meta.input.documents, [{
        text: 'hello',
        name: 'myDoc',
        id: '1',
        score: 0.6,
      }])
    })

    it('defaults model provider to custom', () => {
      span = {
        context () {
          return {
            _tags: {},
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'llm',
        '_ml_obs.meta.model_name': 'myModel',
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assert.strictEqual(payload.meta.model_provider, 'custom')
    })

    it('sets an error appropriately', () => {
      span = {
        context () {
          return {
            _tags: {
              'error.message': 'error message',
              'error.type': 'error type',
              'error.stack': 'error stack',
            },
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'llm',
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assertObjectContains(payload, {
        meta: {
          'error.message': 'error message',
          'error.type': 'error type',
          'error.stack': 'error stack',
        },
        status: 'error',
        tags: ['error_type:error type'],
      })
    })

    it('uses the error itself if the span does not have specific error fields', () => {
      span = {
        context () {
          return {
            _tags: {
              error: new Error('error message'),
            },
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'llm',
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assert.strictEqual(payload.meta['error.message'], 'error message')
      assert.strictEqual(payload.meta['error.type'], 'Error')
      assert.ok(payload.meta['error.stack'])
      assert.strictEqual(payload.status, 'error')

      assertObjectContains(payload.tags, ['error_type:Error'])
    })

    it('uses the same error type in meta and tags for an error subclass', () => {
      class RateLimitError extends Error {}

      span = {
        context () {
          return {
            _tags: {
              error: new RateLimitError('rate limited'),
            },
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'llm',
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assert.strictEqual(payload.meta['error.type'], 'RateLimitError')
      assertObjectContains(payload.tags, ['error_type:RateLimitError'])
    })

    it('keeps error fields from the error tag that the span does not set explicitly', () => {
      const error = new Error('error message')

      span = {
        context () {
          return {
            _tags: {
              error,
              'error.type': 'ExplicitType',
            },
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'llm',
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assert.strictEqual(payload.meta['error.type'], 'ExplicitType')
      assert.strictEqual(payload.meta['error.message'], 'error message')
      assert.strictEqual(payload.meta['error.stack'], error.stack)
      assertObjectContains(payload.tags, ['error_type:ExplicitType'])
    })

    it('marks the span as an error without error fields when the error tag is not an error', () => {
      span = {
        context () {
          return {
            _tags: {
              error: true,
            },
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'llm',
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assert.strictEqual(payload.status, 'error')
      assert.ok(!('error.type' in payload.meta))
      assert.ok(!('error.full_serialized' in payload.meta))
      assert.ok(!payload.tags.some(tag => tag.startsWith('error_type:')))
    })

    it('uses the span name from the tag if provided', () => {
      span = {
        _name: 'test',
        context () {
          return {
            _tags: {},
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'llm',
        '_ml_obs.name': 'mySpan',
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assert.strictEqual(payload.name, 'mySpan')
    })

    it('attaches session id if provided', () => {
      span = {
        context () {
          return {
            _tags: {},
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'llm',
        '_ml_obs.session_id': '1234',
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assert.strictEqual(payload.session_id, '1234')
      assertObjectContains(payload.tags, ['session_id:1234'])
    })

    it('sets span tags appropriately', () => {
      span = {
        context () {
          return {
            _tags: {},
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'llm',
        '_ml_obs.tags': { hostname: 'localhost', foo: 'bar', source: 'mySource' },
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assertObjectContains(payload.tags, ['source:mySource', 'hostname:localhost', 'foo:bar'])
    })

    it('fans out array-valued user tags into one wire entry per element', () => {
      // Regression for https://github.com/DataDog/dd-trace-js/issues/8662 — a single
      // `"key:v1,v2"` entry on the wire gets comma-split at intake, leaving every
      // value after the first orphaned (UI shows a bare `v2` token, `@key:v2` filter
      // does not match). One `key:value` per element preserves each value as its
      // own facet. Empty arrays still emit `key:` so `_dd.cost_tags` references
      // keep finding a wire entry.
      span = {
        context () {
          return {
            _tags: {},
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'llm',
        '_ml_obs.tags': {
          'tool.shell.bin': ['grep', 'head'],
          'tool.shell.cmd': ['git log'],
          'tool.shell.argv': [],
          'tool.shell.flags': [null, 'verbose'],
          'tool.shell.name': 'bash',
        },
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assertObjectContains(payload.tags, [
        'tool.shell.bin:grep',
        'tool.shell.bin:head',
        'tool.shell.cmd:git log',
        'tool.shell.argv:',
        'tool.shell.flags:',
        'tool.shell.flags:verbose',
        'tool.shell.name:bash',
      ])
      assert.ok(
        !payload.tags.includes('tool.shell.bin:grep,head'),
        'array values must not collapse into a single comma-joined entry',
      )
    })

    it('keeps cost-tag references and their wire entries consistent for empty arrays', () => {
      // The cost-tag validator only checks that the referenced key is present in the
      // tag object, not that it produces a wire entry. Dropping empty arrays from
      // the wire would leave `_dd.cost_tags: ['team']` pointing at a key with no
      // matching `team:*` tag, so dd-go would drop or misattribute the cost
      // dimension. Empty arrays therefore stay on the wire as `key:`, matching the
      // pre-fan-out shape.
      span = {
        context () {
          return {
            _tags: {},
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'llm',
        '_ml_obs.tags': { team: [] },
        '_ml_obs.meta.metadata._dd.cost_tags': ['team'],
      })

      processor.process(span)
      const payload = writer.append.getCall(0).firstArg

      assertObjectContains(payload.tags, ['team:'])
      assert.deepStrictEqual(payload.meta.metadata._dd.cost_tags, ['team'])
    })

    it('marks the apm span with _dd.llmobs.submitted=1 for sdk-tagged spans', () => {
      const apmTags = {}
      span = {
        context () {
          return {
            _tags: apmTags,
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'llm',
      })

      writer.append.returns(true)
      processor.process(span)

      assert.strictEqual(apmTags['_dd.llmobs.submitted'], '1')
    })

    it('does not mark non-llmobs apm spans with _dd.llmobs.submitted', () => {
      const apmTags = {}
      span = {
        context () {
          return {
            _tags: apmTags,
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }
      // intentionally not registered with the tagger

      processor.process(span)

      assert.strictEqual(apmTags['_dd.llmobs.submitted'], undefined)
    })

    it('does not mark the apm span when format throws (no event submitted)', () => {
      const apmTags = {}
      span = {
        _name: 'broken',
        context () {
          return {
            _tags: apmTags,
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, { '_ml_obs.meta.span.kind': 'llm' })

      // simulate format failing — no LLMObs event will be submitted
      sinon.stub(processor, 'format').throws(new Error('boom'))

      processor.process(span)

      // Without an LLMObs event, dd-go would otherwise reparent OTel children
      // under a span that produced no event. Tag must stay off.
      assert.strictEqual(apmTags['_dd.llmobs.submitted'], undefined)
      sinon.assert.notCalled(writer.append)
    })

    it('does not mark the apm span when format returns null (event dropped)', () => {
      const apmTags = {}
      span = {
        context () {
          return {
            _tags: apmTags,
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, { '_ml_obs.meta.span.kind': 'llm' })

      // simulate user span processor dropping the event
      sinon.stub(processor, 'format').returns(null)

      processor.process(span)

      assert.strictEqual(apmTags['_dd.llmobs.submitted'], undefined)
      sinon.assert.notCalled(writer.append)
    })

    it('does not mark the apm span when writer.append throws', () => {
      const apmTags = {}
      span = {
        context () {
          return {
            _tags: apmTags,
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, { '_ml_obs.meta.span.kind': 'llm' })

      // simulate writer.append throwing (e.g. JSON.stringify failure in
      // byte-length probing on an unsanitized payload)
      writer.append.throws(new Error('boom'))

      processor.process(span)

      assert.strictEqual(apmTags['_dd.llmobs.submitted'], undefined)
    })

    it('still submits the LLMObs event when gen_ai APM tagging fails', () => {
      const apmTags = {}
      span = {
        _name: 'test',
        _startTime: 0,
        _duration: 1,
        context () {
          return {
            _tags: apmTags,
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) {
              if (key.startsWith('gen_ai.')) throw new Error('boom')
              this._tags[key] = value
            },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, { '_ml_obs.meta.span.kind': 'llm' })

      processor.process(span)

      assert.strictEqual(apmTags['gen_ai.operation.name'], undefined)
      sinon.assert.called(log.debug)
      sinon.assert.called(writer.append)
    })

    it('does not mark the apm span when writer.append silently drops (buffer full)', () => {
      const apmTags = {}
      span = {
        context () {
          return {
            _tags: apmTags,
            getTags () { return this._tags },
            getTag (key) { return this._tags[key] },
            setTag (key, value) { this._tags[key] = value },
            toTraceId () { return '123' },
            toSpanId () { return '456' },
          }
        },
      }

      LLMObsTagger.tagMap.set(span, { '_ml_obs.meta.span.kind': 'llm' })

      // simulate writer.append returning false to signal the event was
      // dropped (e.g. per-routing buffer is full)
      writer.append.returns(false)

      processor.process(span)

      assert.strictEqual(apmTags['_dd.llmobs.submitted'], undefined)
    })
  })

  describe('APM meta_struct routing', () => {
    function createSpan (extraTags = {}, priority) {
      const apmTags = {}
      const trace = {}
      const context = {
        _spanId: '456',
        _sampling: { priority },
        _tags: apmTags,
        _trace: trace,
        getTags () { return this._tags },
        getTag (key) { return this._tags[key] },
        setTag (key, value) { this._tags[key] = value },
        toTraceId () { return '123' },
        toSpanId () { return '456' },
      }
      const span = {
        _name: 'llm.request',
        _startTime: 1,
        _duration: 2,
        context () { return context },
      }
      LLMObsTagger.tagMap.set(span, {
        '_ml_obs.meta.span.kind': 'llm',
        '_ml_obs.meta.model_name': 'model',
        '_ml_obs.meta.model_provider': 'provider',
        '_ml_obs.meta.ml_app': 'app',
        '_ml_obs.trace_id': 'llm-trace',
        ...extraTags,
      })
      return { apmTags, span }
    }

    it('uses the traditional writer immediately when the configured exporter is incompatible', () => {
      const { span } = createSpan()
      span.tracer = () => ({ _exporter: {} })

      processor.process(span)
      processor.processTrace({ spans: [span], willExport: true })

      assert.strictEqual(span.meta_struct, undefined)
      sinon.assert.calledOnce(writer.append)
    })

    for (const origin of ['http://localhost:8126', '', undefined]) {
      it(`routes kept spans appropriately with override origin ${JSON.stringify(origin)}`, () => {
        writer.append.returns(true)
        const { apmTags, span } = createSpan({}, AUTO_KEEP)

        processor.process(span)
        sinon.assert.notCalled(writer.append)
        getEnvironmentVariable.withArgs('_DD_LLMOBS_OVERRIDE_ORIGIN').returns(origin)
        processor.processTrace({ spans: [span], willExport: true })
        processor.processPending()

        if (origin) {
          assert.strictEqual(span.meta_struct, undefined)
          assert.strictEqual(apmTags['_dd.llmobs.submitted'], '1')
          sinon.assert.calledOnceWithExactly(writer.append, sinon.match({ trace_id: 'llm-trace' }), {
            apiKey: undefined,
            site: undefined,
          })
        } else {
          assert.ok(span.meta_struct._llmobs)
          sinon.assert.notCalled(writer.append)
        }
      })
    }

    it('uses APM intake when the override origin is removed before trace processing', () => {
      getEnvironmentVariable.withArgs('_DD_LLMOBS_OVERRIDE_ORIGIN').returns('http://localhost:8126')
      const { span } = createSpan({}, AUTO_KEEP)
      processor.process(span)
      sinon.assert.notCalled(writer.append)

      getEnvironmentVariable.withArgs('_DD_LLMOBS_OVERRIDE_ORIGIN').returns(undefined)
      processor.processTrace({ spans: [span], willExport: true })

      assert.ok(span.meta_struct._llmobs)
      sinon.assert.notCalled(writer.append)
    })

    it('attaches kept events to meta_struct without marking direct submission', () => {
      const { apmTags, span } = createSpan({}, AUTO_KEEP)

      processor.process(span)
      processor.processTrace({ spans: [span], willExport: true })

      assertObjectContains(span.meta_struct._llmobs, {
        trace_id: 'llm-trace',
        name: 'llm.request',
        ml_app: 'app',
        tags: {
          ml_app: 'app',
          source: 'integration',
        },
        meta: {
          span: { kind: 'llm' },
          model_name: 'model',
          model_provider: 'provider',
        },
      })
      assert.strictEqual(apmTags['_dd.llmobs.submitted'], undefined)
      sinon.assert.notCalled(writer.append)
      processor.processPending()
      sinon.assert.notCalled(writer.append)
    })

    it('nests the serialized error with the other error fields in meta_struct', () => {
      const { apmTags, span } = createSpan({}, AUTO_KEEP)
      const error = new Error('boom')
      apmTags.error = error

      processor.process(span)
      processor.processTrace({ spans: [span], willExport: true })

      const { meta } = span.meta_struct._llmobs
      assert.deepStrictEqual(meta.error, {
        message: 'boom',
        type: 'Error',
        stack: error.stack,
        full_serialized: inspect(error),
      })
      assert.ok(!('error.full_serialized' in meta))
    })

    for (const priority of [USER_REJECT, AUTO_REJECT]) {
      it(`uses the writer when sampling priority ${priority} predicts the APM trace will be dropped`, () => {
        const { apmTags, span } = createSpan({}, priority)
        writer.append.returns(true)

        processor.process(span)
        processor.processTrace({ spans: [span], willExport: true })

        assert.strictEqual(span.meta_struct, undefined)
        sinon.assert.calledOnce(writer.append)
        assert.strictEqual(apmTags['_dd.llmobs.submitted'], '1')
      })
    }

    it('rescues events when the APM trace will not be exported', () => {
      const { apmTags, span } = createSpan()
      writer.append.returns(true)

      processor.process(span)
      processor.processTrace({ spans: [span], willExport: false })

      assert.strictEqual(span.meta_struct, undefined)
      sinon.assert.calledOnce(writer.append)
      assert.strictEqual(apmTags['_dd.llmobs.submitted'], '1')
    })

    it('uses the writer when repeated tag keys cannot be represented losslessly', () => {
      const { span } = createSpan({ '_ml_obs.tags': { topic: ['math', 'logic'] } })

      processor.process(span)
      processor.processTrace({ spans: [span], willExport: true })

      assert.strictEqual(span.meta_struct, undefined)
      sinon.assert.calledOnce(writer.append)
    })

    it('uses the writer when tag keys collide after agentless normalization', () => {
      const { span } = createSpan({
        '_ml_obs.tags': {
          'customer.tier': 'gold',
          customer_tier: 'silver',
        },
      })

      processor.process(span)
      processor.processTrace({ spans: [span], willExport: true })

      assert.strictEqual(span.meta_struct, undefined)
      sinon.assert.calledOnce(writer.append)
      assert.deepStrictEqual(writer.append.firstCall.args[0].tags.filter(tag => tag.startsWith('customer')), [
        'customer.tier:gold',
        'customer_tier:silver',
      ])
    })

    it('attaches boolean arrays to meta_struct', () => {
      const metadata = { flags: [true, false], nested: [{ enabled: false, flags: [false, true] }] }
      const { span } = createSpan({ '_ml_obs.meta.metadata': metadata })

      processor.process(span)
      processor.processTrace({ spans: [span], willExport: true })

      assert.deepStrictEqual(span.meta_struct._llmobs.meta.metadata, metadata)
      sinon.assert.notCalled(writer.append)
    })

    it('uses the writer for multi-tenant routing', () => {
      const routing = { apiKey: 'tenant-key', site: 'tenant.example' }
      const { span } = createSpan({
        '_dd.llmobs.routing.api_key': routing.apiKey,
        '_dd.llmobs.routing.site': routing.site,
      })

      processor.process(span)
      processor.processTrace({ spans: [span], willExport: true })

      assert.strictEqual(span.meta_struct, undefined)
      sinon.assert.calledOnce(writer.append)
      assert.deepStrictEqual(writer.append.firstCall.args[1], routing)
    })

    it('rescues pending events when destroyed before their trace closes', () => {
      const { span } = createSpan()

      processor.process(span)
      processor.destroy()

      sinon.assert.calledOnce(writer.append)
    })

    it('does not retain attached events after handing them to the APM trace', () => {
      const { span } = createSpan()

      processor.process(span)
      processor.processTrace({ spans: [span], willExport: true })
      processor.processPending()

      assert.ok(span.meta_struct._llmobs)
      sinon.assert.notCalled(writer.append)
    })

    it('caches spans by identity when separate traces use the same span id', () => {
      const first = createSpan({ '_ml_obs.name': 'first' }).span
      const second = createSpan({ '_ml_obs.name': 'second' }).span

      processor.process(first)
      processor.process(second)
      processor.processTrace({ spans: [first, second], willExport: true })

      assert.strictEqual(first.meta_struct._llmobs.name, 'first')
      assert.strictEqual(second.meta_struct._llmobs.name, 'second')
    })
  })
})
