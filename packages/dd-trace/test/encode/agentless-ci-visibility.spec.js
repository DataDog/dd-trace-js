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
  let trace
  let AgentlessCiVisibilityEncoder

  beforeEach(() => {
    logger = {
      debug: sinon.stub(),
    }
    AgentlessCiVisibilityEncoder = proxyquire('../../src/encode/agentless-ci-visibility', {
      '../log': logger,
    }).AgentlessCiVisibilityEncoder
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

    it('flushes buffered events on conflicting test_levels and preserves test.command and test_session.name', () => {
      const flushedPayloads = []
      const realFlushingWriter = {
        flush () {
          if (localEncoder.count() > 0) {
            flushedPayloads.push(msgpack.decode(localEncoder.makePayload(), { useBigInt64: true }))
          }
        },
      }
      const localEncoder = new AgentlessCiVisibilityEncoder(realFlushingWriter, { tags: {} })

      localEncoder.addMetadataTags({
        test_levels: {
          'test.command': 'mocha test.js',
          'test_session.name': 'package-a',
          'ci.provider.name': 'github',
          'git.repository_url': 'https://github.com/example/repo-a.git',
          'git.commit.sha': 'a'.repeat(40),
          'git.tag': 'v1.0.0',
        },
      })
      localEncoder.encode([{
        ...trace[0],
        type: 'test',
        meta: {
          'test.name': 'run-a-buffered',
          'test.command': 'mocha test.js',
          'test_session.name': 'package-a',
          'ci.provider.name': 'github',
          'git.repository_url': 'https://github.com/example/repo-a.git',
          'git.commit.sha': 'a'.repeat(40),
          'git.tag': 'v1.0.0',
        },
      }])

      // Run B switches test.command, test_session.name, and checkout while run A's event is buffered.
      localEncoder.addMetadataTags({
        test_levels: {
          'test.command': 'rstest run',
          'test_session.name': 'package-b',
          'ci.provider.name': 'github',
          'git.repository_url': 'https://github.com/example/repo-b.git',
          'git.commit.sha': 'b'.repeat(40),
        },
      })

      assert.strictEqual(flushedPayloads.length, 1)
      assert.strictEqual(flushedPayloads[0].metadata.test_levels['test.command'], 'mocha test.js')
      assert.strictEqual(flushedPayloads[0].metadata.test_levels['test_session.name'], 'package-a')
      assert.strictEqual(
        flushedPayloads[0].metadata.test_levels['git.repository_url'],
        'https://github.com/example/repo-a.git'
      )
      assert.strictEqual(flushedPayloads[0].metadata.test_levels['git.commit.sha'], 'a'.repeat(40))
      assert.strictEqual(flushedPayloads[0].metadata.test_levels['git.tag'], 'v1.0.0')
      assert.strictEqual(flushedPayloads[0].events[0].content.meta['test.name'], 'run-a-buffered')

      localEncoder.encode([{
        ...trace[0],
        type: 'test',
        meta: {
          'test.name': 'run-b',
          'test.command': 'rstest run',
          'test_session.name': 'package-b',
          'ci.provider.name': 'github',
          'git.repository_url': 'https://github.com/example/repo-b.git',
          'git.commit.sha': 'b'.repeat(40),
        },
      }])

      const secondDecoded = msgpack.decode(localEncoder.makePayload(), { useBigInt64: true })
      assert.deepStrictEqual(secondDecoded.metadata.test_levels, {
        'test.command': 'rstest run',
        'test_session.name': 'package-b',
        'ci.provider.name': 'github',
        'git.repository_url': 'https://github.com/example/repo-b.git',
        'git.commit.sha': 'b'.repeat(40),
      })
      assert.strictEqual(secondDecoded.metadata.test_levels['git.tag'], undefined)
    })

    it('flushes buffered events before clearing or changing test capability metadata', () => {
      const flushedPayloads = []
      const realFlushingWriter = {
        flush () {
          if (localEncoder.count() > 0) {
            flushedPayloads.push(msgpack.decode(localEncoder.makePayload(), { useBigInt64: true }))
          }
        },
      }
      const localEncoder = new AgentlessCiVisibilityEncoder(realFlushingWriter, { tags: {} })

      localEncoder.addMetadataTags({
        test: {
          '_dd.library_capabilities.auto_test_retries': '1',
          '_dd.library_capabilities.early_flake_detection': '1',
          '_dd.library_capabilities.impacted_tests': '1',
        },
      })
      localEncoder.encode([{
        ...trace[0],
        type: 'test',
        meta: { 'test.name': 'node-test' },
      }])

      localEncoder.addMetadataTags({
        test: {
          '_dd.library_capabilities.auto_test_retries': undefined,
          '_dd.library_capabilities.early_flake_detection': undefined,
          '_dd.library_capabilities.impacted_tests': '1',
        },
      })

      assert.strictEqual(flushedPayloads.length, 1)
      assert.deepStrictEqual(flushedPayloads[0].metadata.test, {
        '_dd.library_capabilities.auto_test_retries': '1',
        '_dd.library_capabilities.early_flake_detection': '1',
        '_dd.library_capabilities.impacted_tests': '1',
      })
      assert.strictEqual(flushedPayloads[0].events[0].content.meta['test.name'], 'node-test')

      localEncoder.encode([{
        ...trace[0],
        type: 'test',
        meta: { 'test.name': 'browser-test' },
      }])

      const browserPayload = msgpack.decode(localEncoder.makePayload(), { useBigInt64: true })
      assert.deepStrictEqual(browserPayload.metadata.test, {
        '_dd.library_capabilities.impacted_tests': '1',
      })
      assert.strictEqual(browserPayload.events[0].content.meta['test.name'], 'browser-test')
    })

    it('isolates test_levels and test capability metadata per session across interleaved overlapping runs', () => {
      const flushedPayloads = []
      const realFlushingWriter = {
        flush () {
          if (localEncoder.count() > 0) {
            flushedPayloads.push(msgpack.decode(localEncoder.makePayload(), { useBigInt64: true }))
          }
        },
      }
      const localEncoder = new AgentlessCiVisibilityEncoder(realFlushingWriter, { tags: {} })

      const sessionA = '1001'
      const sessionB = '2002'

      localEncoder.addMetadataTags({
        test_levels: {
          'test.command': 'rstest run --node',
          'test_session.name': 'session-node',
          'git.repository_url': 'https://github.com/example/repo-a.git',
          'git.commit.sha': 'a'.repeat(40),
          'git.tag': 'v1.0.0',
        },
        test: {
          '_dd.library_capabilities.auto_test_retries': '1',
          '_dd.library_capabilities.impacted_tests': '1',
        },
      }, sessionA)

      localEncoder.encode([{
        ...trace[0],
        type: 'test',
        meta: {
          test_session_id: sessionA,
          'test.name': 'node-1',
        },
      }])

      localEncoder.addMetadataTags({
        test_levels: {
          'test.command': 'rstest run --browser',
          'test_session.name': 'session-browser',
          'git.repository_url': 'https://github.com/example/repo-b.git',
          'git.commit.sha': 'b'.repeat(40),
        },
        test: {
          '_dd.library_capabilities.auto_test_retries': undefined,
          '_dd.library_capabilities.impacted_tests': '1',
        },
      }, sessionB)

      // Adding metadata for sessionB must not corrupt sessionA's buffered event.
      assert.strictEqual(flushedPayloads.length, 0)

      localEncoder.encode([{
        ...trace[0],
        type: 'test',
        meta: {
          test_session_id: sessionB,
          'test.name': 'browser-1',
        },
      }])

      // Encoding sessionB flushes sessionA first under sessionA's metadata.
      assert.strictEqual(flushedPayloads.length, 1)
      assert.strictEqual(flushedPayloads[0].metadata.test_levels['test.command'], 'rstest run --node')
      assert.strictEqual(flushedPayloads[0].metadata.test_levels['git.tag'], 'v1.0.0')
      assert.deepStrictEqual(flushedPayloads[0].metadata.test, {
        '_dd.library_capabilities.auto_test_retries': '1',
        '_dd.library_capabilities.impacted_tests': '1',
      })
      assert.strictEqual(flushedPayloads[0].events[0].content.meta['test.name'], 'node-1')

      // Interleaving back to sessionA flushes sessionB under sessionB's metadata and restores sessionA.
      localEncoder.encode([{
        ...trace[0],
        type: 'test',
        meta: {
          test_session_id: sessionA,
          'test.name': 'node-2',
        },
      }])

      assert.strictEqual(flushedPayloads.length, 2)
      assert.strictEqual(flushedPayloads[1].metadata.test_levels['test.command'], 'rstest run --browser')
      assert.strictEqual(flushedPayloads[1].metadata.test_levels['git.tag'], undefined)
      assert.deepStrictEqual(flushedPayloads[1].metadata.test, {
        '_dd.library_capabilities.impacted_tests': '1',
      })
      assert.strictEqual(flushedPayloads[1].events[0].content.meta['test.name'], 'browser-1')

      const finalPayload = msgpack.decode(localEncoder.makePayload(), { useBigInt64: true })
      assert.strictEqual(finalPayload.metadata.test_levels['test.command'], 'rstest run --node')
      assert.strictEqual(finalPayload.metadata.test_levels['git.tag'], 'v1.0.0')
      assert.deepStrictEqual(finalPayload.metadata.test, {
        '_dd.library_capabilities.auto_test_retries': '1',
        '_dd.library_capabilities.impacted_tests': '1',
      })
      assert.strictEqual(finalPayload.events[0].content.meta['test.name'], 'node-2')
    })

    it('restores global metadata (including cleared capability keys) for unregistered events after a session', () => {
      const flushedPayloads = []
      const realFlushingWriter = {
        flush () {
          if (localEncoder.count() > 0) {
            flushedPayloads.push(msgpack.decode(localEncoder.makePayload(), { useBigInt64: true }))
          }
        },
      }
      const localEncoder = new AgentlessCiVisibilityEncoder(realFlushingWriter, { tags: {} })

      localEncoder.addMetadataTags({
        test_levels: {
          'test.command': 'manual-runner',
        },
        test: {
          '_dd.library_capabilities.auto_test_retries': '1',
          '_dd.library_capabilities.impacted_tests': '1',
        },
      })
      localEncoder.addMetadataTags({
        test: {
          '_dd.library_capabilities.auto_test_retries': undefined,
        },
      })

      const sessionA = trace[0].trace_id.toString(10)
      localEncoder.addMetadataTags({
        test_levels: {
          'test.command': 'rstest run',
        },
        test: {
          '_dd.library_capabilities.auto_test_retries': '1',
          '_dd.library_capabilities.impacted_tests': '1',
        },
      }, sessionA)

      localEncoder.encode([{
        ...trace[0],
        type: 'test',
        meta: {
          test_session_id: sessionA,
          'test.name': 'rstest-case',
        },
      }])
      localEncoder.encode([{
        ...trace[0],
        type: 'test_session_end',
        meta: {},
      }])

      // Unregistered / manual test event must restore global metadata instead of inheriting sessionA's.
      localEncoder.encode([{
        ...trace[0],
        type: 'test',
        meta: {
          'test.name': 'manual-case',
        },
      }])

      assert.strictEqual(flushedPayloads.length, 1)
      assert.strictEqual(flushedPayloads[0].metadata.test_levels['test.command'], 'rstest run')
      assert.strictEqual(
        flushedPayloads[0].metadata.test['_dd.library_capabilities.auto_test_retries'],
        '1'
      )

      // Re-enabling a previously cleared global capability key must still flush the buffered manual event first.
      localEncoder.addMetadataTags({
        test: {
          '_dd.library_capabilities.auto_test_retries': '1',
        },
      })

      assert.strictEqual(flushedPayloads.length, 2)
      assert.strictEqual(flushedPayloads[1].metadata.test_levels['test.command'], 'manual-runner')
      assert.deepStrictEqual(flushedPayloads[1].metadata.test, {
        '_dd.library_capabilities.impacted_tests': '1',
      })
      assert.strictEqual(flushedPayloads[1].events[0].content.meta['test.name'], 'manual-case')
    })

    it('keeps batching when unscoped metadata matches the active session metadata', () => {
      const flushedPayloads = []
      const realFlushingWriter = {
        flush () {
          if (localEncoder.count() > 0) {
            flushedPayloads.push(msgpack.decode(localEncoder.makePayload(), { useBigInt64: true }))
          }
        },
      }
      const localEncoder = new AgentlessCiVisibilityEncoder(realFlushingWriter, { tags: {} })

      const sessionA = '4004'
      const sharedLevels = {
        'test.command': 'vitest run',
        'test_session.name': 'vitest-session',
      }
      const sharedCaps = {
        '_dd.library_capabilities.auto_test_retries': '1',
      }
      localEncoder.addMetadataTags({ test_levels: sharedLevels, test: sharedCaps }, sessionA)
      localEncoder.encode([{
        ...trace[0],
        type: 'test',
        meta: {
          test_session_id: sessionA,
          'test.name': 'suite-1-test',
        },
      }])

      // Unscoped write with identical effective test_levels (like Vitest no-worker-init suite start).
      localEncoder.addMetadataTags({ test_levels: sharedLevels })
      localEncoder.encode([{
        ...trace[0],
        type: 'test',
        meta: {
          test_session_id: sessionA,
          'test.name': 'suite-2-test',
        },
      }])

      assert.strictEqual(flushedPayloads.length, 0)
      const payload = msgpack.decode(localEncoder.makePayload(), { useBigInt64: true })
      assert.strictEqual(payload.events.length, 2)
      assert.deepStrictEqual(payload.metadata.test_levels, sharedLevels)
      assert.deepStrictEqual(payload.metadata.test, sharedCaps)
    })

    it('keeps buffered unregistered test events on global metadata when a new session registers', () => {
      const flushedPayloads = []
      const realFlushingWriter = {
        flush () {
          if (localEncoder.count() > 0) {
            flushedPayloads.push(msgpack.decode(localEncoder.makePayload(), { useBigInt64: true }))
          }
        },
      }
      const localEncoder = new AgentlessCiVisibilityEncoder(realFlushingWriter, { tags: {} })

      // Global metadata has no test_levels entry; encode an unregistered manual test event first.
      localEncoder.encode([{
        ...trace[0],
        type: 'test',
        meta: {
          'test.name': 'manual-test',
        },
      }])

      // Registering the next session must defer applying its metadata until its first event arrives.
      const sessionB = '5005'
      localEncoder.addMetadataTags({
        test_levels: {
          'test.command': 'rstest run',
        },
        test: {
          '_dd.library_capabilities.auto_test_retries': '1',
        },
      }, sessionB)

      assert.strictEqual(flushedPayloads.length, 0)

      localEncoder.encode([{
        ...trace[0],
        type: 'test',
        meta: {
          test_session_id: sessionB,
          'test.name': 'rstest-case',
        },
      }])

      assert.strictEqual(flushedPayloads.length, 1)
      assert.strictEqual(flushedPayloads[0].metadata.test_levels, undefined)
      assert.strictEqual(flushedPayloads[0].metadata.test, undefined)
      assert.strictEqual(flushedPayloads[0].events[0].content.meta['test.name'], 'manual-test')

      const sessionPayload = msgpack.decode(localEncoder.makePayload(), { useBigInt64: true })
      assert.strictEqual(sessionPayload.metadata.test_levels['test.command'], 'rstest run')
      assert.deepStrictEqual(sessionPayload.metadata.test, {
        '_dd.library_capabilities.auto_test_retries': '1',
      })
      assert.strictEqual(sessionPayload.events[0].content.meta['test.name'], 'rstest-case')
    })

    it('preserves active session metadata when non-test APM spans are encoded', () => {
      const flushedPayloads = []
      const realFlushingWriter = {
        flush () {
          if (localEncoder.count() > 0) {
            flushedPayloads.push(msgpack.decode(localEncoder.makePayload(), { useBigInt64: true }))
          }
        },
      }
      const localEncoder = new AgentlessCiVisibilityEncoder(realFlushingWriter, { tags: {} })

      const sessionA = '6006'
      localEncoder.addMetadataTags({
        test_levels: {
          'test.command': 'vitest run',
          'test_session.name': 'my-test-session-name',
        },
      }, sessionA)

      // Early non-test APM span (e.g. vitest-early-span) encoded before capabilities arrive.
      localEncoder.encode([{
        ...trace[0],
        type: 'custom',
        name: 'vitest.early.span',
        meta: {},
      }])

      localEncoder.addMetadataTags({
        test: {
          '_dd.library_capabilities.auto_test_retries': '1',
        },
      }, sessionA)

      localEncoder.encode([{
        ...trace[0],
        type: 'test',
        meta: {
          test_session_id: sessionA,
          'test.name': 'vitest-case',
        },
      }])

      // Another non-test APM span encoded while the session is active must not wipe metadata.test.
      localEncoder.encode([{
        ...trace[0],
        type: 'http',
        name: 'http.request',
        meta: {},
      }])

      assert.strictEqual(flushedPayloads.length, 0)
      const payload = msgpack.decode(localEncoder.makePayload(), { useBigInt64: true })
      assert.strictEqual(payload.events.length, 3)
      assert.strictEqual(payload.metadata.test_levels['test.command'], 'vitest run')
      assert.deepStrictEqual(payload.metadata.test, {
        '_dd.library_capabilities.auto_test_retries': '1',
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

  it('clamps negative and non-finite durations to 0 across all event types while keeping 0 and positive values', () => {
    const start = 1700000000000000000
    const base = {
      ...trace[0],
      start,
      meta: {
        test_session_id: '101',
        test_module_id: '102',
        test_suite_id: '103',
      },
    }

    encoder.encode([
      { ...base, type: 'test_session_end', duration: -1 },
      { ...base, type: 'test_module_end', duration: -998779 },
      { ...base, type: 'test_suite_end', duration: -837891 },
      { ...base, type: 'test', duration: Number.NaN },
      { ...base, type: 'span', duration: Number.POSITIVE_INFINITY },
      { ...base, type: 'test_suite_end', duration: 0 },
      { ...base, type: 'test', duration: 1 },
    ])

    const decoded = msgpack.decode(encoder.makePayload(), { useBigInt64: true })
    assert.deepStrictEqual(
      decoded.events.map(event => ({ type: event.type, duration: event.content.duration })),
      [
        { type: 'test_session_end', duration: 0 },
        { type: 'test_module_end', duration: 0 },
        { type: 'test_suite_end', duration: 0 },
        { type: 'test', duration: 0 },
        { type: 'span', duration: 0 },
        { type: 'test_suite_end', duration: 0 },
        { type: 'test', duration: 1 },
      ]
    )
  })
})
