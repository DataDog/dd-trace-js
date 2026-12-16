'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach, afterEach } = require('mocha')
const msgpack = require('@msgpack/msgpack')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

const { assertObjectContains } = require('../../../../integration-tests/helpers')
require('../setup/core')
const id = require('../../src/id')
const { MAX_SIZE, OverflowError } = require('../../src/msgpack')

const {
  MAX_NAME_LENGTH,
  MAX_SERVICE_LENGTH,
  MAX_RESOURCE_NAME_LENGTH,
  MAX_TYPE_LENGTH,
  MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION,
  DEFAULT_SPAN_NAME,
  DEFAULT_SERVICE_NAME,
} = require('../../src/encode/tags-processors')

const { version: ddTraceVersion } = require('../../../../package.json')

describe('agentless-ci-visibility-encode', () => {
  let encoder
  let writer
  let logger
  let incrementCountMetric
  let distributionMetric
  let monotonicNow
  let trace
  let AgentlessCiVisibilityEncoder
  let INTAKE_MAX_PAYLOAD_SIZE

  beforeEach(() => {
    logger = {
      debug: sinon.stub(),
      error: sinon.stub(),
    }
    incrementCountMetric = sinon.stub()
    distributionMetric = sinon.stub()
    let nowMs = 0
    monotonicNow = sinon.stub().callsFake(() => nowMs)
    monotonicNow.advance = deltaMs => {
      nowMs += deltaMs
    }
    const encoderModule = proxyquire('../../src/encode/agentless-ci-visibility', {
      '../log': logger,
      '../ci-visibility/telemetry': {
        incrementCountMetric,
        distributionMetric,
        monotonicNow,
      },
    })
    AgentlessCiVisibilityEncoder = encoderModule.AgentlessCiVisibilityEncoder
    INTAKE_MAX_PAYLOAD_SIZE = encoderModule.INTAKE_MAX_PAYLOAD_SIZE
    writer = { flush: sinon.spy() }
    encoder = new AgentlessCiVisibilityEncoder(writer, { tags: {} })

    trace = [{
      trace_id: id('1234abcd1234abcd'),
      span_id: id('1234abcd1234abcd'),
      parent_id: id('1234abcd1234abcd'),
      name: 'test',
      resource: 'test-r',
      service: 'test-s',
      type: 'foo',
      error: 0,
      meta: {
        bar: 'baz',
      },
      metrics: {
        positive: 123456712345,
        negative: -123456712345,
        float: 1.23456712345,
        negativefloat: -1.23456789,
        bigfloat: 12345678.9,
        bignegativefloat: -12345678.9,
      },
      start: 123,
      duration: 456,
    }]
  })

  it('should encode to msgpack', () => {
    encoder.encode(trace)

    const buffer = encoder.makePayload()
    const decodedTrace = msgpack.decode(buffer, { useBigInt64: true })

    const spanEvent = decodedTrace.events[0]
    assert.strictEqual(spanEvent.content.trace_id.toString(10), trace[0].trace_id.toString(10))
    assert.strictEqual(spanEvent.content.span_id.toString(10), trace[0].span_id.toString(10))
    assert.strictEqual(spanEvent.content.parent_id.toString(10), trace[0].parent_id.toString(10))
    assertObjectContains(decodedTrace, {
      version: 1,
      metadata: {
        '*': {
          language: 'javascript',
          library_version: ddTraceVersion,
        },
      },
      events: [{
        type: 'span',
        version: 1,
        content: {
          name: 'test',
          resource: 'test-r',
          service: 'test-s',
          type: 'foo',
          error: 0,
          start: 123,
          duration: 456,
        },
      }],
    })

    assert.deepStrictEqual(spanEvent.content.meta, {
      bar: 'baz',
    })
    assertObjectContains(spanEvent.content.metrics, {
      float: 1.23456712345,
      negativefloat: -1.23456789,
      bigfloat: 12345678.9,
      bignegativefloat: -12345678.9,
    })

    assert.strictEqual(spanEvent.content.metrics.positive, 123456712345)
    assert.strictEqual(spanEvent.content.metrics.negative, -123456712345)
  })

  it('should encode runtime-id from tags, reflecting a mutation made after construction', () => {
    const tags = { 'runtime-id': 'initial-id' }
    const localEncoder = new AgentlessCiVisibilityEncoder(writer, { tags })

    localEncoder.encode(trace)
    const firstDecoded = msgpack.decode(localEncoder.makePayload(), { useBigInt64: true })
    assert.strictEqual(firstDecoded.metadata['*']['runtime-id'], 'initial-id')

    tags['runtime-id'] = 'refreshed-id'

    localEncoder.encode(trace)
    const secondDecoded = msgpack.decode(localEncoder.makePayload(), { useBigInt64: true })
    assert.strictEqual(secondDecoded.metadata['*']['runtime-id'], 'refreshed-id')
  })

  it('should encode env from tags, reflecting a mutation made after construction', () => {
    const tags = { env: 'initial-env' }
    const localEncoder = new AgentlessCiVisibilityEncoder(writer, { tags })

    localEncoder.encode(trace)
    const firstDecoded = msgpack.decode(localEncoder.makePayload(), { useBigInt64: true })
    assert.strictEqual(firstDecoded.metadata['*'].env, 'initial-env')

    tags.env = 'refreshed-env'

    localEncoder.encode(trace)
    const secondDecoded = msgpack.decode(localEncoder.makePayload(), { useBigInt64: true })
    assert.strictEqual(secondDecoded.metadata['*'].env, 'refreshed-env')
  })

  it('should report its count', () => {
    assert.strictEqual(encoder.count(), 0)

    encoder.encode(trace)

    assert.strictEqual(encoder.count(), 1)

    encoder.encode(trace)

    assert.strictEqual(encoder.count(), 2)
  })

  it('should reset after making a payload', () => {
    encoder.encode(trace)
    encoder.makePayload()

    assert.strictEqual(encoder.count(), 0)
  })

  it('clears the subclass _eventCount when the chunk cap fires mid-encode', () => {
    // Encode a fine trace so `_eventCount` is non-zero before the cap
    // fires. The regression this pins is the inherited `AgentEncoder.encode`
    // catch path calling `this._reset()` (base helper) instead of
    // `this.reset()` (virtual): the base helper clears `_traceBytes` and the
    // string cache but leaves `_eventCount` stale, so the next `makePayload`
    // patches the `events` array prefix with a count larger than the bytes
    // that actually made it through.
    encoder.encode(trace)
    assert.ok(encoder._eventCount > 0, 'precondition: _eventCount must be primed before the cap fires')

    sinon.stub(encoder._traceBytes, 'reserve').callsFake(() => {
      throw new OverflowError(MAX_SIZE + 1)
    })

    encoder.encode(trace)

    assert.strictEqual(
      encoder._eventCount, 0,
      'overflow must route through the subclass reset() and clear _eventCount'
    )
  })

  it('throws ERR_MSGPACK_CHUNK_OVERFLOW when the assembled payload exceeds the cap', () => {
    // The events live in `_traceBytes` and the metadata prefix is encoded into
    // a fresh chunk at flush time, then both are concatenated. Each chunk is
    // capped on its own, so the metadata prefix and the events can both sit
    // under MAX_SIZE while the assembled buffer blows past it. The metadata
    // prefix is also built inside `makePayload`, so an oversized metadata tag
    // overflows here and not during `encode` — both paths have to surface the
    // tagged error so the writer can drop the payload instead of crashing.
    encoder.encode(trace)

    encoder._traceBytes.length = MAX_SIZE + 1

    assert.throws(() => encoder.makePayload(), OverflowError)
  })

  it('should truncate name, service, type and resource when they are too long', () => {
    const tooLongString = new Array(500).fill('a').join('')
    const resourceTooLongString = new Array(10000).fill('a').join('')
    const traceToTruncate = [{
      trace_id: id('1234abcd1234abcd'),
      span_id: id('1234abcd1234abcd'),
      parent_id: id('1234abcd1234abcd'),
      error: 0,
      meta: {
        bar: 'baz',
      },
      metrics: {},
      name: tooLongString,
      resource: resourceTooLongString,
      type: tooLongString,
      service: tooLongString,
      start: 123,
      duration: 456,
    }]
    encoder.encode(traceToTruncate)

    const buffer = encoder.makePayload()
    const decodedTrace = msgpack.decode(buffer, { useBigInt64: true })

    assert.ok(decodedTrace)
    const spanEvent = decodedTrace.events[0]
    assert.strictEqual(spanEvent.content.type.length, MAX_TYPE_LENGTH)
    assert.strictEqual(spanEvent.content.name.length, MAX_NAME_LENGTH)
    assert.strictEqual(spanEvent.content.service.length, MAX_SERVICE_LENGTH)
    // ellipsis is added
    assert.strictEqual(spanEvent.content.resource.length, MAX_RESOURCE_NAME_LENGTH + 3)
  })

  it('should fallback to a default name and service if they are not present', () => {
    const traceToTruncate = [{
      trace_id: id('1234abcd1234abcd'),
      span_id: id('1234abcd1234abcd'),
      parent_id: id('1234abcd1234abcd'),
      error: 0,
      meta: {
        bar: 'baz',
      },
      metrics: {},
      resource: 'resource',
      start: 123,
      duration: 456,
    }]
    encoder.encode(traceToTruncate)

    const buffer = encoder.makePayload()
    const decodedTrace = msgpack.decode(buffer, { useBigInt64: true })

    assert.ok(decodedTrace)
    const spanEvent = decodedTrace.events[0]
    assert.strictEqual(spanEvent.content.service, DEFAULT_SERVICE_NAME)
    assert.strictEqual(spanEvent.content.name, DEFAULT_SPAN_NAME)
  })

  it('should encode all events including non-test spans alongside test sessions', () => {
    const traceWithMixedSpans = [
      {
        trace_id: id('1234abcd1234abcd'),
        span_id: id('1234abcd1234abcd'),
        parent_id: id('1234abcd1234abcd'),
        error: 0,
        meta: {},
        metrics: {},
        start: 123,
        duration: 456,
        type: 'test_session_end',
        name: '',
        resource: '',
        service: '',
      },
      {
        trace_id: id('1234abcd1234abcd'),
        span_id: id('1234abcd1234abcd'),
        parent_id: id('1234abcd1234abcd'),
        error: 0,
        meta: {},
        metrics: {},
        start: 123,
        duration: 456,
        type: 'http',
        name: '',
        resource: '',
        service: '',
      },
    ]

    encoder.encode(traceWithMixedSpans)

    const buffer = encoder.makePayload()
    const decodedTrace = msgpack.decode(buffer, { useBigInt64: true })
    assert.strictEqual(decodedTrace.events.length, 2)
    assert.strictEqual(decodedTrace.events[0].type, 'test_session_end')
    assert.deepStrictEqual(decodedTrace.events[0].content.type, 'test_session_end')
    assert.strictEqual(decodedTrace.events[1].type, 'span')
  })

  it('does not crash if test_session_id is in meta but not test_module_id', () => {
    const traceToTruncate = [{
      trace_id: id('1234abcd1234abcd'),
      span_id: id('1234abcd1234abcd'),
      parent_id: id('1234abcd1234abcd'),
      error: 0,
      meta: {
        test_session_id: '1234abcd1234abcd',
      },
      metrics: {},
      start: 123,
      duration: 456,
      type: 'foo',
      name: '',
      resource: '',
      service: '',
    }]
    encoder.encode(traceToTruncate)
    const buffer = encoder.makePayload()
    const decodedTrace = msgpack.decode(buffer, { useBigInt64: true })
    const spanEvent = decodedTrace.events[0]
    assert.strictEqual(spanEvent.type, 'span')
    assert.strictEqual(spanEvent.version, 1)
  })

  describe('addMetadataTags', () => {
    afterEach(() => {
      encoder.metadataTags = {}
      encoder.wildcardMetadataTags = {}
    })

    it('should add simple metadata tags', () => {
      const tags = {
        test: { tag: 'value1' },
        test_session_end: { tag: 'value2' },
      }
      encoder.addMetadataTags(tags)
      assert.deepStrictEqual(encoder.metadataTags, tags)
    })

    it('should merge dictionaries if there are values already', () => {
      encoder.metadataTags = {
        test: { tag: 'value1' },
      }
      const tags = {
        test: { other: 'value2' },
        test_session_end: { tag: 'value3' },
      }
      encoder.addMetadataTags(tags)
      assert.deepStrictEqual(encoder.metadataTags, {
        test: { tag: 'value1', other: 'value2' },
        test_session_end: { tag: 'value3' },
      })
    })

    it('should handle empty tags', () => {
      encoder.metadataTags = { test: { tag: 'value1' } }
      encoder.addMetadataTags({})
      assert.deepStrictEqual(encoder.metadataTags, { test: { tag: 'value1' } })
    })

    // The CI Visibility flow calls `addMetadataTags` from two channels —
    // `ci:<framework>:session:start` adds `test_session.name`, and the async
    // `ci:<framework>:library-configuration` callback adds capability tags
    // once the backend responds. If an integration finishes a span between
    // those two calls (e.g. a `dns.promises.lookup` from vite startup), the
    // encoder previously flushed the payload prefix on the first `encode()`
    // and the later capability tags never reached the wire.
    it('encodes metadata at flush time, not at first encode', () => {
      encoder.addMetadataTags({ test: { 'test_session.name': 'my-session' } })
      encoder.encode(trace)
      encoder.addMetadataTags({
        test: { '_dd.library_capabilities.auto_test_retries': '1' },
        test_session_end: { 'test_session.name': 'my-session' },
      })

      const buffer = encoder.makePayload()
      const decoded = msgpack.decode(buffer, { useBigInt64: true })

      assert.deepStrictEqual(decoded.metadata.test, {
        'test_session.name': 'my-session',
        '_dd.library_capabilities.auto_test_retries': '1',
      })
      assert.deepStrictEqual(decoded.metadata.test_session_end, {
        'test_session.name': 'my-session',
      })
      assert.strictEqual(decoded.events.length, 1)
    })

    it('encodes metadata added across multiple flushes', () => {
      encoder.encode(trace)
      encoder.addMetadataTags({ test: { 'first.flush.tag': '1' } })
      const firstBuffer = encoder.makePayload()
      const firstDecoded = msgpack.decode(firstBuffer, { useBigInt64: true })
      assert.deepStrictEqual(firstDecoded.metadata.test, { 'first.flush.tag': '1' })

      encoder.encode(trace)
      encoder.addMetadataTags({ test: { 'second.flush.tag': '2' } })
      const secondBuffer = encoder.makePayload()
      const secondDecoded = msgpack.decode(secondBuffer, { useBigInt64: true })

      assert.deepStrictEqual(secondDecoded.metadata.test, {
        'first.flush.tag': '1',
        'second.flush.tag': '2',
      })
    })

    it('stores wildcard tags in wildcardMetadataTags and leaves metadataTags untouched', () => {
      encoder.addMetadataTags({
        '*': { 'test.command': 'mocha', 'test_session.name': 'my-session' },
        test: { 'test_session.name': 'my-session' },
      })

      assert.deepStrictEqual(encoder.wildcardMetadataTags, {
        'test.command': 'mocha',
        'test_session.name': 'my-session',
      })
      assert.deepStrictEqual(encoder.metadataTags, {
        test: { 'test_session.name': 'my-session' },
      })
    })

    it('merges successive wildcard tags without clearing previously set ones', () => {
      encoder.addMetadataTags({ '*': { 'test.command': 'mocha' } })
      encoder.addMetadataTags({ '*': { 'test_session.name': 'my-session' } })

      assert.deepStrictEqual(encoder.wildcardMetadataTags, {
        'test.command': 'mocha',
        'test_session.name': 'my-session',
      })
    })

    it('encodes wildcard tags into metadata["*"] in the payload', () => {
      encoder.addMetadataTags({
        '*': { 'test.command': 'mocha', 'test_session.name': 'my-session' },
        test: { '_dd.library_capabilities.auto_test_retries': '1' },
      })
      encoder.encode(trace)

      const buffer = encoder.makePayload()
      const decoded = msgpack.decode(buffer, { useBigInt64: true })

      assert.strictEqual(decoded.metadata['*']['test.command'], 'mocha')
      assert.strictEqual(decoded.metadata['*']['test_session.name'], 'my-session')
      assert.deepStrictEqual(decoded.metadata.test, {
        '_dd.library_capabilities.auto_test_retries': '1',
      })
    })

    it('stores metadata tags for the test levels target', () => {
      encoder.addMetadataTags({
        test_levels: { 'test.command': 'mocha' },
        'test*': { tag: 'value' },
        invalid: { tag: 'value' },
      })

      assert.deepStrictEqual(encoder.metadataTags, {
        test_levels: { 'test.command': 'mocha' },
      })
    })

    it('encodes test levels target tags into the payload', () => {
      encoder.addMetadataTags({
        test_levels: { 'test.command': 'mocha', 'test_session.name': 'my-session' },
      })
      encoder.encode(trace)

      const buffer = encoder.makePayload()
      const decoded = msgpack.decode(buffer, { useBigInt64: true })

      assert.deepStrictEqual(decoded.metadata.test_levels, {
        'test.command': 'mocha',
        'test_session.name': 'my-session',
      })
    })

    it('removes matching test levels metadata tags from test level events', () => {
      encoder.addMetadataTags({
        test_levels: {
          'git.repository_url': 'https://github.com/DataDog/dd-trace-js.git',
          'ci.provider.name': 'github',
        },
      })
      trace[0].type = 'test'
      trace[0].meta = {
        'git.repository_url': 'https://github.com/DataDog/dd-trace-js.git',
        'ci.provider.name': 'github',
        'test.name': 'does not move',
      }

      encoder.encode(trace)

      const buffer = encoder.makePayload()
      const decoded = msgpack.decode(buffer, { useBigInt64: true })
      const testEvent = decoded.events[0]

      assert.deepStrictEqual(decoded.metadata.test_levels, {
        'git.repository_url': 'https://github.com/DataDog/dd-trace-js.git',
        'ci.provider.name': 'github',
      })
      assert.deepStrictEqual(testEvent.content.meta, {
        'test.name': 'does not move',
      })
    })

    it('keeps git and ci tags event local when test levels metadata is not set', () => {
      trace[0].type = 'test'
      trace[0].meta = {
        'git.repository_url': 'https://github.com/DataDog/dd-trace-js.git',
        'ci.provider.name': 'github',
      }

      encoder.encode(trace)

      const buffer = encoder.makePayload()
      const decoded = msgpack.decode(buffer, { useBigInt64: true })
      const testEvent = decoded.events[0]

      assert.strictEqual(decoded.metadata.test_levels, undefined)
      assert.deepStrictEqual(testEvent.content.meta, {
        'git.repository_url': 'https://github.com/DataDog/dd-trace-js.git',
        'ci.provider.name': 'github',
      })
    })

    it('keeps event git and ci tags when they differ from test levels metadata', () => {
      encoder.addMetadataTags({
        test_levels: {
          'git.branch': 'main',
          'ci.job.name': 'unit-tests',
        },
      })
      trace[0].type = 'test'
      trace[0].meta = {
        'git.branch': 'feature',
        'ci.job.name': 'unit-tests',
      }

      encoder.encode(trace)

      const buffer = encoder.makePayload()
      const decoded = msgpack.decode(buffer, { useBigInt64: true })
      const testEvent = decoded.events[0]

      assert.deepStrictEqual(decoded.metadata.test_levels, {
        'git.branch': 'main',
        'ci.job.name': 'unit-tests',
      })
      assert.deepStrictEqual(testEvent.content.meta, {
        'git.branch': 'feature',
      })
    })

    it('keeps custom git and ci tags event local', () => {
      encoder.addMetadataTags({
        test_levels: {
          'git.repository_url': 'https://github.com/DataDog/dd-trace-js.git',
          'ci.provider.name': 'github',
        },
      })
      trace[0].type = 'test'
      trace[0].meta = {
        'git.repository_url': 'https://github.com/DataDog/dd-trace-js.git',
        'ci.provider.name': 'github',
        'git.custom': 'one-off-git-tag',
        'ci.custom': 'one-off-ci-tag',
      }

      encoder.encode(trace)

      const buffer = encoder.makePayload()
      const decoded = msgpack.decode(buffer, { useBigInt64: true })
      const testEvent = decoded.events[0]

      assert.deepStrictEqual(decoded.metadata.test_levels, {
        'git.repository_url': 'https://github.com/DataDog/dd-trace-js.git',
        'ci.provider.name': 'github',
      })
      assert.deepStrictEqual(testEvent.content.meta, {
        'git.custom': 'one-off-git-tag',
        'ci.custom': 'one-off-ci-tag',
      })
    })

    it('does not remove test levels metadata tags from non-test-level spans', () => {
      encoder.addMetadataTags({
        test_levels: {
          'git.repository_url': 'https://github.com/DataDog/dd-trace-js.git',
          'ci.provider.name': 'github',
        },
      })
      trace[0].type = 'worker'
      trace[0].meta = {
        'git.repository_url': 'https://github.com/DataDog/dd-trace-js.git',
        'ci.provider.name': 'github',
      }

      encoder.encode(trace)

      const buffer = encoder.makePayload()
      const decoded = msgpack.decode(buffer, { useBigInt64: true })
      const spanEvent = decoded.events[0]

      assert.deepStrictEqual(decoded.metadata.test_levels, {
        'git.repository_url': 'https://github.com/DataDog/dd-trace-js.git',
        'ci.provider.name': 'github',
      })
      assert.deepStrictEqual(spanEvent.content.meta, {
        'git.repository_url': 'https://github.com/DataDog/dd-trace-js.git',
        'ci.provider.name': 'github',
      })
    })

    it('truncates test levels metadata values like test optimization span meta', () => {
      const overlong = 'a'.repeat(MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION + 1)
      const expected = `${'a'.repeat(MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION)}...`
      encoder.addMetadataTags({
        test_levels: {
          'git.commit.message': overlong,
        },
      })
      trace[0].type = 'test'
      trace[0].meta = {
        'git.commit.message': overlong,
      }

      encoder.encode(trace)

      const buffer = encoder.makePayload()
      const decoded = msgpack.decode(buffer, { useBigInt64: true })
      const testEvent = decoded.events[0]

      assert.strictEqual(decoded.metadata.test_levels['git.commit.message'], expected)
      assert.deepStrictEqual(testEvent.content.meta, {})
    })

    it('does not mutate span meta when hoisting ids or deduplicating test levels tags', () => {
      encoder.addMetadataTags({
        test_levels: {
          'git.repository_url': 'https://github.com/DataDog/dd-trace-js.git',
          'ci.provider.name': 'github',
        },
      })
      const testMeta = {
        test_session_id: '101',
        test_module_id: '102',
        test_suite_id: '103',
        itr_correlation_id: 'corr-1',
        'git.repository_url': 'https://github.com/DataDog/dd-trace-js.git',
        'ci.provider.name': 'github',
        'test.name': 'stays in meta',
      }
      const suiteMeta = {
        itr_correlation_id: 'corr-2',
        'git.repository_url': 'https://github.com/DataDog/dd-trace-js.git',
        'test.suite': 'suite-a',
      }
      const moduleMeta = {
        'ci.provider.name': 'github',
        'test.module': 'mod-a',
      }
      const sessionMeta = {
        'ci.provider.name': 'github',
        'test.command': 'mocha',
      }
      const originalTestMeta = { ...testMeta }
      const originalSuiteMeta = { ...suiteMeta }
      const originalModuleMeta = { ...moduleMeta }
      const originalSessionMeta = { ...sessionMeta }

      encoder.encode([
        { ...trace[0], type: 'test', meta: testMeta },
        { ...trace[0], type: 'test_suite_end', meta: suiteMeta },
        { ...trace[0], type: 'test_module_end', meta: moduleMeta },
        { ...trace[0], type: 'test_session_end', meta: sessionMeta },
      ])

      assert.deepStrictEqual(testMeta, originalTestMeta)
      assert.deepStrictEqual(suiteMeta, originalSuiteMeta)
      assert.deepStrictEqual(moduleMeta, originalModuleMeta)
      assert.deepStrictEqual(sessionMeta, originalSessionMeta)

      const decoded = msgpack.decode(encoder.makePayload(), { useBigInt64: true })
      assert.strictEqual(decoded.events[0].content.test_session_id, 101n)
      assert.strictEqual(decoded.events[0].content.test_module_id, 102n)
      assert.strictEqual(decoded.events[0].content.test_suite_id, 103n)
      assert.strictEqual(decoded.events[0].content.itr_correlation_id, 'corr-1')
      assert.deepStrictEqual(decoded.events[0].content.meta, { 'test.name': 'stays in meta' })

      assert.strictEqual(decoded.events[1].content.itr_correlation_id, 'corr-2')
      assert.deepStrictEqual(decoded.events[1].content.meta, { 'test.suite': 'suite-a' })

      assert.deepStrictEqual(decoded.events[2].content.meta, { 'test.module': 'mod-a' })
      assert.deepStrictEqual(decoded.events[3].content.meta, { 'test.command': 'mocha' })
    })

    it('keeps falsy hoisted id keys in meta without hoisting them', () => {
      const testMeta = {
        test_session_id: '',
        itr_correlation_id: '',
        'test.name': 'empty-ids',
      }
      encoder.encode([{ ...trace[0], type: 'test', meta: testMeta }])

      const decoded = msgpack.decode(encoder.makePayload(), { useBigInt64: true })
      assert.strictEqual(decoded.events[0].version, 1)
      assert.ok(!('test_session_id' in decoded.events[0].content))
      assert.ok(!('itr_correlation_id' in decoded.events[0].content))
      assert.deepStrictEqual(decoded.events[0].content.meta, {
        test_session_id: '',
        itr_correlation_id: '',
        'test.name': 'empty-ids',
      })
    })

    it('truncates overlong meta strings, encodes numeric meta, and skips non-encodable values without mutation', () => {
      const accepted = 'a'.repeat(MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION)
      const overlong = 'b'.repeat(MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION + 1)
      const expectedOverlong = `${'b'.repeat(MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION)}...`
      const testMeta = {
        accepted,
        overlong,
        numeric: 42.5,
        ignoredUndefined: undefined,
        ignoredNull: null,
        ignoredBool: true,
        ignoredObj: { nested: 1 },
      }

      encoder.encode([{ ...trace[0], type: 'test', meta: testMeta }])

      assert.strictEqual(testMeta.overlong, overlong)
      const decoded = msgpack.decode(encoder.makePayload(), { useBigInt64: true })
      assert.deepStrictEqual(decoded.events[0].content.meta, {
        accepted,
        overlong: expectedOverlong,
        numeric: 42.5,
      })
    })
  })

  it('does not pin previous _stringBytes buffers in the cache after a resize', () => {
    const initialBuffer = encoder._stringBytes.buffer
    const longSuffix = 'x'.repeat(80)
    const dataToEncode = []
    for (let i = 0; i < 10000; i++) {
      dataToEncode.push({
        ...trace[0],
        type: 'test',
        meta: { [`k_${i}_${longSuffix}`]: `v_${i}_${longSuffix}` },
      })
    }

    encoder.encode(dataToEncode)

    const finalBuffer = encoder._stringBytes.buffer
    assert.notStrictEqual(initialBuffer, finalBuffer, '_stringBytes must have resized for this test to be meaningful')
    for (const key of Object.keys(encoder._stringMap)) {
      assert.strictEqual(encoder._stringMap[key].buffer, finalBuffer.buffer)
    }
  })

  describe('payload size limits', () => {
    const CHUNK_VALUE = 'a'.repeat(MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION)

    function createFlushingEncoder (tags = {}) {
      const payloads = []
      const flushingWriter = {
        flush: sinon.spy(() => {
          if (localEncoder.count() > 0) {
            payloads.push(localEncoder.makePayload())
          }
        }),
      }
      const localEncoder = new AgentlessCiVisibilityEncoder(flushingWriter, { tags })
      return { encoder: localEncoder, writer: flushingWriter, payloads }
    }

    function createSizedSpan (name, metaChunkCount, padLength = 1000) {
      const meta = { pad: 'p'.repeat(padLength) }
      for (let i = 0; i < metaChunkCount; i++) {
        meta[`k${i}`] = CHUNK_VALUE
      }
      return {
        ...trace[0],
        type: 'test',
        name,
        meta,
        metrics: {},
      }
    }

    function measurePrefixSize (tags = {}, metadata = undefined) {
      const probe = new AgentlessCiVisibilityEncoder({ flush: () => {} }, { tags })
      if (metadata) probe.addMetadataTags(metadata)
      return probe.makePayload().length
    }

    function createSpanWithExactEncodedSize (name, targetEventBytes) {
      // Each 5000-byte value with a short fixstr key (`k0`..`k999`) encodes to ~5009-5011 bytes.
      // Using two str32 pad keys (each adjustable across 32..5000 bytes) spans >9900 bytes with no gaps.
      const approxChunkBytes = MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION + 10
      let chunkCount = Math.max(0, Math.floor((targetEventBytes - 4000) / approxChunkBytes))
      const basePad = 1000
      const build = (count, padA, padB) => {
        const span = createSizedSpan(name, count, padA)
        span.meta.pad2 = 'q'.repeat(padB)
        return span
      }
      const measure = count => {
        const probeSpan = build(count, basePad, basePad)
        const probe = new AgentlessCiVisibilityEncoder({ flush: () => {} }, { tags: {} })
        probe._encodeEvent(probe._traceBytes, 'test', 1, {
          ...probeSpan,
          meta: { ...probeSpan.meta },
          metrics: {},
        })
        return probe._traceBytes.length
      }
      let delta = targetEventBytes - measure(chunkCount)
      const maxTotalPad = MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION * 2
      while (basePad * 2 + delta > maxTotalPad) {
        chunkCount++
        delta = targetEventBytes - measure(chunkCount)
      }
      while (basePad * 2 + delta < 64 && chunkCount > 0) {
        chunkCount--
        delta = targetEventBytes - measure(chunkCount)
      }
      const totalPad = basePad * 2 + delta
      const padA = Math.min(MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION, Math.max(32, Math.floor(totalPad / 2)))
      const padB = totalPad - padA
      assert.ok(
        padA >= 32 && padA <= MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION &&
        padB >= 32 && padB <= MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION,
        `pad lengths (${padA}, ${padB}) must stay in str32 non-truncated range`
      )
      return build(chunkCount, padA, padB)
    }

    it('reports buffered event count across empty and multi-event traces', () => {
      encoder.encode([])
      assert.strictEqual(encoder.count(), 0)

      encoder.encode([
        { ...trace[0], name: 'span-1' },
        { ...trace[0], name: 'span-2' },
      ])
      assert.strictEqual(encoder.count(), 2)
    })

    it('splits a single large trace across multiple payloads within the 5 MiB intake cap', () => {
      const { encoder: localEncoder, payloads } = createFlushingEncoder()
      const totalSpans = 140
      const largeTrace = []
      for (let i = 0; i < totalSpans; i++) {
        largeTrace.push(createSizedSpan(`span-${i}`, 10))
      }

      localEncoder.encode(largeTrace)
      if (localEncoder.count() > 0) {
        payloads.push(localEncoder.makePayload())
      }

      assert.ok(payloads.length >= 3, `expected at least 3 payloads, got ${payloads.length}`)
      const decodedNames = []
      for (const payload of payloads) {
        assert.ok(payload.length <= INTAKE_MAX_PAYLOAD_SIZE)
        const decoded = msgpack.decode(payload, { useBigInt64: true })
        for (const event of decoded.events) {
          decodedNames.push(event.content.name)
        }
      }

      assert.strictEqual(decodedNames.length, totalSpans)
      assert.strictEqual(decodedNames[0], 'span-0')
      assert.strictEqual(decodedNames[totalSpans - 1], `span-${totalSpans - 1}`)
      sinon.assert.notCalled(incrementCountMetric)
    })

    it('flushes buffered events before a large event that would push the combined payload over 5 MiB', () => {
      const { encoder: localEncoder, payloads } = createFlushingEncoder()
      // ~1.8 MiB stays under the 2 MiB soft limit; ~3.5 MiB alone fits under 5 MiB,
      // but together they exceed 5 MiB and previously sent a 5.3 MiB HTTP 413 payload.
      const bufferedSpan = createSizedSpan('buffered-1.8m', 360)
      const incomingSpan = createSizedSpan('incoming-3.5m', 710)

      localEncoder.encode([bufferedSpan])
      assert.strictEqual(payloads.length, 0)
      assert.strictEqual(localEncoder.count(), 1)

      localEncoder.encode([incomingSpan])

      assert.strictEqual(payloads.length, 2)
      assert.ok(payloads[0].length <= INTAKE_MAX_PAYLOAD_SIZE)
      assert.ok(payloads[1].length <= INTAKE_MAX_PAYLOAD_SIZE)
      assert.strictEqual(localEncoder.count(), 0)

      const firstDecoded = msgpack.decode(payloads[0], { useBigInt64: true })
      const secondDecoded = msgpack.decode(payloads[1], { useBigInt64: true })
      assert.deepStrictEqual(firstDecoded.events.map(e => e.content.name), ['buffered-1.8m'])
      assert.deepStrictEqual(secondDecoded.events.map(e => e.content.name), ['incoming-3.5m'])
      sinon.assert.notCalled(incrementCountMetric)
    })

    it('accepts a combined payload at exact INTAKE_MAX_PAYLOAD_SIZE and splits at +1 byte', () => {
      const prefixSize = measurePrefixSize()
      const firstEventBytes = 1_800_000
      const remainingBytes = INTAKE_MAX_PAYLOAD_SIZE - prefixSize - firstEventBytes
      const firstSpan = createSpanWithExactEncodedSize('first', firstEventBytes)

      // Exact boundary: both events fit together in one payload of exact INTAKE_MAX_PAYLOAD_SIZE.
      const exactSecondSpan = createSpanWithExactEncodedSize('second-exact', remainingBytes)
      const exactRun = createFlushingEncoder()
      exactRun.encoder.encode([firstSpan])
      assert.strictEqual(exactRun.payloads.length, 0)
      exactRun.encoder.encode([exactSecondSpan])

      assert.strictEqual(exactRun.payloads.length, 1)
      assert.strictEqual(exactRun.payloads[0].length, INTAKE_MAX_PAYLOAD_SIZE)
      assert.deepStrictEqual(
        msgpack.decode(exactRun.payloads[0], { useBigInt64: true }).events.map(e => e.content.name),
        ['first', 'second-exact']
      )

      // First rejected combined size (+1 byte): flushes first event, then puts second event in next payload.
      const overByOneSecondSpan = createSpanWithExactEncodedSize('second-over', remainingBytes + 1)
      const splitRun = createFlushingEncoder()
      splitRun.encoder.encode([firstSpan])
      splitRun.encoder.encode([overByOneSecondSpan])

      assert.strictEqual(splitRun.payloads.length, 2)
      assert.ok(splitRun.payloads[0].length <= INTAKE_MAX_PAYLOAD_SIZE)
      assert.ok(splitRun.payloads[1].length <= INTAKE_MAX_PAYLOAD_SIZE)
      assert.deepStrictEqual(
        msgpack.decode(splitRun.payloads[0], { useBigInt64: true }).events.map(e => e.content.name),
        ['first']
      )
      assert.deepStrictEqual(
        msgpack.decode(splitRun.payloads[1], { useBigInt64: true }).events.map(e => e.content.name),
        ['second-over']
      )
      sinon.assert.notCalled(incrementCountMetric)
    })

    it('accepts a single event at exact INTAKE_MAX_PAYLOAD_SIZE and drops at +1 byte', () => {
      const prefixSize = measurePrefixSize()
      const maxEventBytes = INTAKE_MAX_PAYLOAD_SIZE - prefixSize

      const acceptedSpan = createSpanWithExactEncodedSize('exact-limit', maxEventBytes)
      const acceptedRun = createFlushingEncoder()
      acceptedRun.encoder.encode([acceptedSpan])

      assert.strictEqual(acceptedRun.payloads.length, 1)
      assert.strictEqual(acceptedRun.payloads[0].length, INTAKE_MAX_PAYLOAD_SIZE)
      assert.strictEqual(acceptedRun.encoder.count(), 0)
      sinon.assert.notCalled(incrementCountMetric)

      const rejectedSpan = createSpanWithExactEncodedSize('over-by-one', maxEventBytes + 1)
      const rejectedRun = createFlushingEncoder()
      rejectedRun.encoder.encode([rejectedSpan])

      assert.strictEqual(rejectedRun.payloads.length, 0)
      assert.strictEqual(rejectedRun.encoder.count(), 0)
      sinon.assert.calledOnce(logger.error)
      sinon.assert.calledOnceWithExactly(
        incrementCountMetric,
        'endpoint_payload.dropped',
        { endpoint: 'test_cycle', statusCode: undefined, errorType: 'encoder_limit' }
      )
    })

    it('drops a single oversized event while preserving previously buffered and subsequent events', () => {
      const { encoder: localEncoder, payloads } = createFlushingEncoder()
      const beforeSpan = { ...trace[0], type: 'test', name: 'before' }
      const oversizedSpan = createSizedSpan('too-big', 1100)
      const afterSpan = { ...trace[0], type: 'test', name: 'after' }

      localEncoder.encode([beforeSpan])
      localEncoder.encode([oversizedSpan, afterSpan])
      payloads.push(localEncoder.makePayload())

      assert.strictEqual(payloads.length, 1)
      assert.ok(payloads[0].length <= INTAKE_MAX_PAYLOAD_SIZE)
      const decoded = msgpack.decode(payloads[0], { useBigInt64: true })
      assert.deepStrictEqual(decoded.events.map(e => e.content.name), ['before', 'after'])
      sinon.assert.calledOnce(logger.error)
      sinon.assert.calledOnceWithExactly(
        incrementCountMetric,
        'endpoint_payload.dropped',
        { endpoint: 'test_cycle', statusCode: undefined, errorType: 'encoder_limit' }
      )
    })

    it('flushes previously buffered events when a mid-trace event hits OverflowError and keeps encoding', () => {
      const { encoder: localEncoder, payloads } = createFlushingEncoder()
      const firstSpan = { ...trace[0], type: 'test', name: 'buffered-ok' }
      const overflowingSpan = { ...trace[0], type: 'test', name: 'triggers-overflow' }
      const trailingSpan = { ...trace[0], type: 'test', name: 'after-recovery' }

      localEncoder.encode([firstSpan])

      const originalReserve = localEncoder._traceBytes.reserve.bind(localEncoder._traceBytes)
      let failNextEvent = true
      sinon.stub(localEncoder._traceBytes, 'reserve').callsFake(size => {
        if (failNextEvent) {
          failNextEvent = false
          throw new OverflowError(MAX_SIZE + 1)
        }
        return originalReserve(size)
      })

      localEncoder.encode([overflowingSpan, trailingSpan])
      if (localEncoder.count() > 0) {
        payloads.push(localEncoder.makePayload())
      }

      assert.strictEqual(payloads.length, 2)
      assert.deepStrictEqual(
        msgpack.decode(payloads[0], { useBigInt64: true }).events.map(e => e.content.name),
        ['buffered-ok']
      )
      assert.deepStrictEqual(
        msgpack.decode(payloads[1], { useBigInt64: true }).events.map(e => e.content.name),
        ['after-recovery']
      )
      sinon.assert.calledOnce(logger.error)
      sinon.assert.calledOnceWithExactly(
        incrementCountMetric,
        'endpoint_payload.dropped',
        { endpoint: 'test_cycle', statusCode: undefined, errorType: 'encoder_limit' }
      )
    })

    it('accounts for metadata prefix size when enforcing the 5 MiB cap', () => {
      const { encoder: localEncoder, payloads } = createFlushingEncoder()
      localEncoder.addMetadataTags({
        '*': { large_meta: 'm'.repeat(2 * 1024 * 1024) },
      })

      const fitsSpan = createSizedSpan('fits-with-meta', 360) // ~1.8 MiB + 2 MiB prefix = ~3.8 MiB
      const exceedsSpan = createSizedSpan('exceeds-with-meta', 650) // ~3.25 MiB + 2 MiB prefix = ~5.25 MiB

      localEncoder.encode([fitsSpan, exceedsSpan])

      assert.strictEqual(payloads.length, 1)
      assert.ok(payloads[0].length <= INTAKE_MAX_PAYLOAD_SIZE)
      assert.deepStrictEqual(
        msgpack.decode(payloads[0], { useBigInt64: true }).events.map(e => e.content.name),
        ['fits-with-meta']
      )
      sinon.assert.calledOnceWithExactly(
        incrementCountMetric,
        'endpoint_payload.dropped',
        { endpoint: 'test_cycle', statusCode: undefined, errorType: 'encoder_limit' }
      )
    })

    it('drops events immediately when metadata prefix alone reaches INTAKE_MAX_PAYLOAD_SIZE', () => {
      const { encoder: localEncoder, payloads } = createFlushingEncoder()
      localEncoder.addMetadataTags({
        '*': { huge_meta: 'm'.repeat(INTAKE_MAX_PAYLOAD_SIZE) },
      })

      localEncoder.encode([trace[0]])

      assert.strictEqual(payloads.length, 0)
      assert.strictEqual(localEncoder.count(), 0)
      sinon.assert.calledOnce(logger.error)
      sinon.assert.calledOnceWithExactly(
        incrementCountMetric,
        'endpoint_payload.dropped',
        { endpoint: 'test_cycle', statusCode: undefined, errorType: 'encoder_limit' }
      )
    })

    it('throws OverflowError and records telemetry when late metadata pushes makePayload over 5 MiB', () => {
      encoder.encode([createSizedSpan('buffered', 360)]) // ~1.8 MiB
      encoder.addMetadataTags({
        '*': { late_meta: 'm'.repeat(3_600_000) },
      })

      assert.throws(() => encoder.makePayload(), err => {
        assert.ok(err instanceof OverflowError)
        assert.strictEqual(err.code, 'ERR_MSGPACK_CHUNK_OVERFLOW')
        assert.strictEqual(err.limit, INTAKE_MAX_PAYLOAD_SIZE)
        return true
      })

      sinon.assert.calledOnceWithExactly(
        incrementCountMetric,
        'endpoint_payload.dropped',
        { endpoint: 'test_cycle', statusCode: undefined, errorType: 'encoder_limit' }
      )
      const eventsCountCalls = distributionMetric.getCalls()
        .filter(call => call.args[0] === 'endpoint_payload.events_count')
      assert.strictEqual(eventsCountCalls.length, 0)
    })

    it('refuses to exceed INTAKE_MAX_PAYLOAD_SIZE when writer.flush does not drain the encoder', () => {
      const firstSpan = createSizedSpan('buffered-1.8m', 360)
      const secondSpan = createSizedSpan('second-3.5m', 710)

      encoder.encode([firstSpan])
      encoder.encode([secondSpan])

      sinon.assert.calledOnce(writer.flush)
      sinon.assert.calledOnceWithExactly(
        incrementCountMetric,
        'endpoint_payload.dropped',
        { endpoint: 'test_cycle', statusCode: undefined, errorType: 'encoder_limit' }
      )

      const buffer = encoder.makePayload()
      assert.ok(buffer.length <= INTAKE_MAX_PAYLOAD_SIZE)
      assert.deepStrictEqual(
        msgpack.decode(buffer, { useBigInt64: true }).events.map(e => e.content.name),
        ['buffered-1.8m']
      )
    })

    it('excludes mid-trace flush duration from endpoint_payload.events_serialization_ms', () => {
      const slowWriter = {
        flush: sinon.spy(() => {
          monotonicNow.advance(250)
          if (localEncoder.count() > 0) {
            localEncoder.makePayload()
          }
        }),
      }
      const localEncoder = new AgentlessCiVisibilityEncoder(slowWriter, { tags: {} })

      const originalEncodeEvent = localEncoder._encodeEvent.bind(localEncoder)
      sinon.stub(localEncoder, '_encodeEvent').callsFake((...args) => {
        monotonicNow.advance(5)
        return originalEncodeEvent(...args)
      })

      const twoLargeSpans = [
        createSizedSpan('span-a', 450), // > 2 MiB -> triggers mid-trace flush
        createSizedSpan('span-b', 10),
      ]
      localEncoder.encode(twoLargeSpans)

      sinon.assert.calledOnce(slowWriter.flush)
      const serializationCalls = distributionMetric.getCalls()
        .filter(call => call.args[0] === 'endpoint_payload.events_serialization_ms')
      assert.strictEqual(serializationCalls.length, 1)
      assert.strictEqual(serializationCalls[0].args[2], 10)
    })

    it('rethrows non-overflow errors thrown while encoding an event', () => {
      sinon.stub(encoder, '_encodeEvent').throws(new Error('unexpected failure'))

      assert.throws(() => encoder.encode(trace), /unexpected failure/)
    })
  })
})
