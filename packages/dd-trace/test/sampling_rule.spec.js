'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const path = require('node:path')

const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')

require('./setup/core')
const id = require('../src/id')
const SpanContext = require('../src/opentracing/span_context')

/**
 * @param {number} ruleSampleRate
 * @returns {Record<string, string[]>}
 */
function runProgrammaticRegExpRules (ruleSampleRate) {
  const tracerPath = path.resolve(__dirname, '../../..')
  const script = `
    'use strict'

    const assert = require('node:assert/strict')
    const vm = require('node:vm')

    const ruleSampleRate = Number(process.env.DD_TEST_RULE_SAMPLE_RATE)
    const prefix = ruleSampleRate === 0 ? 'drop' : 'keep'
    const matchers = {
      name: vm.runInNewContext('new RegExp("^" + prefix + "[.]name$", "g")', { prefix }),
      service: new RegExp(prefix + '[.]service', 'y'),
      resource: new RegExp('^' + prefix + '[.]resource$', 'g'),
      tag: new RegExp('^' + prefix + '[.]tag$', 'y'),
      emptyTag: /^$/,
    }
    const samplingRules = [
      { name: matchers.name, sampleRate: ruleSampleRate },
      { service: matchers.service, sampleRate: ruleSampleRate },
      { resource: matchers.resource, sampleRate: ruleSampleRate },
      { tags: { 'sampling.tag': matchers.tag }, sampleRate: ruleSampleRate },
      { tags: { 'sampling.empty': matchers.emptyTag }, sampleRate: ruleSampleRate },
    ]
    const tracer = require(${JSON.stringify(tracerPath)}).init({
      plugins: false,
      remoteConfig: false,
      startupLogs: false,
      sampleRate: 1 - ruleSampleRate,
      samplingRules,
    })
    const formats = require(${JSON.stringify(path.join(tracerPath, 'ext/formats'))})

    /**
     * @param {string} name
     * @param {Record<string, string>} [tags]
     */
    function getPriority (name, tags = {}) {
      const span = tracer.startSpan(name)
      for (const [key, value] of Object.entries(tags)) {
        span.setTag(key, value)
      }
      const carrier = {}
      tracer.inject(span, formats.HTTP_HEADERS, carrier)
      span.finish()
      return carrier['x-datadog-sampling-priority']
    }

    const nameMatching = getPriority(prefix + '.name')
    assert.strictEqual(matchers.name.lastIndex, 0)
    const nameMatchingAgain = getPriority(prefix + '.name')
    assert.strictEqual(matchers.name.lastIndex, 0)
    const nameNonMatching = getPriority('other.name')
    const serviceMatching = getPriority('service', { service: prefix + '.service' })
    assert.strictEqual(matchers.service.lastIndex, 0)
    const serviceMatchingAgain = getPriority('service', { service: prefix + '.service' })
    assert.strictEqual(matchers.service.lastIndex, 0)
    const serviceNonMatching = getPriority('service', { service: 'other.' + prefix + '.service' })
    const resourceMatching = getPriority('resource', { resource: prefix + '.resource' })
    assert.strictEqual(matchers.resource.lastIndex, 0)
    const resourceMatchingAgain = getPriority('resource', { resource: prefix + '.resource' })
    assert.strictEqual(matchers.resource.lastIndex, 0)
    const resourceNonMatching = getPriority('resource', { resource: 'other.resource' })
    const tagMatching = getPriority('tag', { 'sampling.tag': prefix + '.tag' })
    assert.strictEqual(matchers.tag.lastIndex, 0)
    const tagMatchingAgain = getPriority('tag', { 'sampling.tag': prefix + '.tag' })
    assert.strictEqual(matchers.tag.lastIndex, 0)
    const tagNonMatching = getPriority('tag', { 'sampling.tag': 'other.tag' })
    const emptyTagMatching = getPriority('empty-tag', { 'sampling.empty': '' })
    const emptyTagMissing = getPriority('empty-tag')

    assert.strictEqual(samplingRules[0].name, matchers.name)
    assert.strictEqual(samplingRules[1].service, matchers.service)
    assert.strictEqual(samplingRules[2].resource, matchers.resource)
    assert.strictEqual(samplingRules[3].tags['sampling.tag'], matchers.tag)
    assert.strictEqual(samplingRules[4].tags['sampling.empty'], matchers.emptyTag)

    process.stdout.write(JSON.stringify({
      name: [nameMatching, nameMatchingAgain, nameNonMatching],
      service: [serviceMatching, serviceMatchingAgain, serviceNonMatching],
      resource: [resourceMatching, resourceMatchingAgain, resourceNonMatching],
      tag: [tagMatching, tagMatchingAgain, tagNonMatching],
      emptyTag: [emptyTagMatching, emptyTagMissing],
    }), () => process.exit())
  `
  const env = {
    ...process.env,
    DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
    DD_REMOTE_CONFIGURATION_ENABLED: 'false',
    DD_TEST_RULE_SAMPLE_RATE: String(ruleSampleRate),
    DD_TRACE_STARTUP_LOGS: 'false',
  }
  delete env.OTEL_LOGS_EXPORTER
  delete env.OTEL_METRICS_EXPORTER
  delete env.OTEL_TRACES_EXPORTER
  const result = spawnSync(process.execPath, ['--eval', script], {
    encoding: 'utf8',
    env,
    timeout: 10_000,
  })

  assert.strictEqual(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

function createDummySpans () {
  const operations = [
    'operation',
    'sub_operation',
    'second_operation',
    'sub_second_operation_1',
    'sub_second_operation_2',
    'sub_sub_second_operation_2',
    'custom_service_span_1',
    'custom_service_span_2',
    'renamed_operation',
    'tagged_operation',
    'resource_named_operation',
  ]

  const ids = [
    id('0234567812345671'),
    id('0234567812345672'),
    id('0234567812345673'),
    id('0234567812345674'),
    id('0234567812345675'),
    id('0234567812345676'),
    id('0234567812345677'),
    id('0234567812345678'),
    id('0234567812345679'),
    id('0234567812345680'),
    id('0234567812345681'),
  ]

  const spans = []
  const spanContexts = []

  for (let idx = 0; idx < operations.length; idx++) {
    const operation = operations[idx]
    const id = ids[idx]
    const spanContext = {
      _spanId: id,
      _sampling: {},
      _trace: {
        started: [],
      },
      _name: operation,
      _tags: {},
      getTag (key) { return this._tags[key] },
    }

    // Give first span a custom service name
    if ([6, 7].includes(idx)) {
      spanContext._tags['service.name'] = 'span-service'
    }

    if (idx === 8) {
      spanContext._name = 'renamed'
    }

    if (idx === 9) {
      spanContext._tags.tagged = 'yup'
      spanContext._tags.and = 'this'
      spanContext._tags.not = 'this'
    }

    if (idx === 10) {
      spanContext._tags['resource.name'] = 'named'
    }

    const span = {
      context: sinon.stub().returns(spanContext),
      tracer: sinon.stub().returns({
        _service: 'test',
      }),
      _name: operation,
    }

    spanContexts.push(spanContext)
    spans.push(span)
  }

  return { spans, spanContexts }
}

describe('sampling rule', () => {
  let spans
  let spanContexts
  let SamplingRule
  let rule

  beforeEach(() => {
    const info = createDummySpans()
    spans = info.spans
    spanContexts = info.spanContexts

    spanContexts[0]._trace.started.push(...spans)

    SamplingRule = require('../src/sampling_rule')
  })

  describe('match', () => {
    it('should not match unsupported matcher values', () => {
      for (const pattern of [{}, null, false, 0, '']) {
        rule = new SamplingRule({ name: pattern })

        assert.strictEqual(rule.match(spans[0]), false)
      }

      rule = new SamplingRule({ tags: { tagged: {} } })

      assert.strictEqual(rule.match(spans[9]), false)
    })

    it('should match wildcard strings', () => {
      for (const pattern of ['*', '**', '***']) {
        rule = new SamplingRule({ name: pattern })

        assert.strictEqual(rule.match(spans[0]), true)
      }
    })

    it('should match with exact strings', () => {
      rule = new SamplingRule({
        service: 'test',
        name: 'operation',
      })

      assert.strictEqual(rule.match(spans[0]), true)
      assert.strictEqual(rule.match(spans[1]), false)
      assert.strictEqual(rule.match(spans[2]), false)
      assert.strictEqual(rule.match(spans[3]), false)
      assert.strictEqual(rule.match(spans[4]), false)
      assert.strictEqual(rule.match(spans[5]), false)
      assert.strictEqual(rule.match(spans[6]), false)
      assert.strictEqual(rule.match(spans[7]), false)
      assert.strictEqual(rule.match(spans[8]), false)
      assert.strictEqual(rule.match(spans[9]), false)
      assert.strictEqual(rule.match(spans[10]), false)
    })

    it('should match with case-insensitive strings', () => {
      const lowerCaseRule = new SamplingRule({
        service: 'test',
        name: 'operation',
      })

      const mixedCaseRule = new SamplingRule({
        service: 'teSt',
        name: 'oPeration',
      })

      assert.strictEqual(lowerCaseRule.match(spans[0]), mixedCaseRule.match(spans[0]))
      assert.strictEqual(lowerCaseRule.match(spans[1]), mixedCaseRule.match(spans[1]))
      assert.strictEqual(lowerCaseRule.match(spans[2]), mixedCaseRule.match(spans[2]))
      assert.strictEqual(lowerCaseRule.match(spans[3]), mixedCaseRule.match(spans[3]))
      assert.strictEqual(lowerCaseRule.match(spans[4]), mixedCaseRule.match(spans[4]))
      assert.strictEqual(lowerCaseRule.match(spans[5]), mixedCaseRule.match(spans[5]))
      assert.strictEqual(lowerCaseRule.match(spans[6]), mixedCaseRule.match(spans[6]))
      assert.strictEqual(lowerCaseRule.match(spans[7]), mixedCaseRule.match(spans[7]))
      assert.strictEqual(lowerCaseRule.match(spans[8]), mixedCaseRule.match(spans[8]))
      assert.strictEqual(lowerCaseRule.match(spans[9]), mixedCaseRule.match(spans[9]))
      assert.strictEqual(lowerCaseRule.match(spans[10]), mixedCaseRule.match(spans[10]))
    })

    it('should match with regexp', () => {
      rule = new SamplingRule({
        service: /test/,
        name: /op.*/,
      })

      assert.strictEqual(rule.match(spans[0]), true)
      assert.strictEqual(rule.match(spans[1]), true)
      assert.strictEqual(rule.match(spans[2]), true)
      assert.strictEqual(rule.match(spans[3]), true)
      assert.strictEqual(rule.match(spans[4]), true)
      assert.strictEqual(rule.match(spans[5]), true)
      assert.strictEqual(rule.match(spans[6]), false)
      assert.strictEqual(rule.match(spans[7]), false)
      assert.strictEqual(rule.match(spans[8]), false)
      assert.strictEqual(rule.match(spans[9]), true)
      assert.strictEqual(rule.match(spans[10]), true)
    })

    it('should match with postfix glob', () => {
      rule = new SamplingRule({
        service: 'test',
        name: 'op*',
      })

      assert.strictEqual(rule.match(spans[0]), true)
      assert.strictEqual(rule.match(spans[1]), false)
      assert.strictEqual(rule.match(spans[2]), false)
      assert.strictEqual(rule.match(spans[3]), false)
      assert.strictEqual(rule.match(spans[4]), false)
      assert.strictEqual(rule.match(spans[5]), false)
      assert.strictEqual(rule.match(spans[6]), false)
      assert.strictEqual(rule.match(spans[7]), false)
      assert.strictEqual(rule.match(spans[8]), false)
      assert.strictEqual(rule.match(spans[9]), false)
      assert.strictEqual(rule.match(spans[10]), false)
    })

    it('should match with prefix glob', () => {
      rule = new SamplingRule({
        service: 'test',
        name: '*operation',
      })

      assert.strictEqual(rule.match(spans[0]), true)
      assert.strictEqual(rule.match(spans[1]), true)
      assert.strictEqual(rule.match(spans[2]), true)
      assert.strictEqual(rule.match(spans[3]), false)
      assert.strictEqual(rule.match(spans[4]), false)
      assert.strictEqual(rule.match(spans[5]), false)
      assert.strictEqual(rule.match(spans[6]), false)
      assert.strictEqual(rule.match(spans[7]), false)
      assert.strictEqual(rule.match(spans[8]), false)
      assert.strictEqual(rule.match(spans[9]), true)
      assert.strictEqual(rule.match(spans[10]), true)
    })

    it('should match with single character any matcher', () => {
      rule = new SamplingRule({
        service: 'test',
        name: 'o?eration',
      })

      assert.strictEqual(rule.match(spans[0]), true)
      assert.strictEqual(rule.match(spans[1]), false)
      assert.strictEqual(rule.match(spans[2]), false)
      assert.strictEqual(rule.match(spans[3]), false)
      assert.strictEqual(rule.match(spans[4]), false)
      assert.strictEqual(rule.match(spans[5]), false)
      assert.strictEqual(rule.match(spans[6]), false)
      assert.strictEqual(rule.match(spans[7]), false)
      assert.strictEqual(rule.match(spans[8]), false)
      assert.strictEqual(rule.match(spans[9]), false)
      assert.strictEqual(rule.match(spans[10]), false)
    })

    it('should consider missing service as match-all for service name', () => {
      rule = new SamplingRule({
        name: 'sub_second_operation_*',
      })

      assert.strictEqual(rule.match(spans[0]), false)
      assert.strictEqual(rule.match(spans[1]), false)
      assert.strictEqual(rule.match(spans[2]), false)
      // Only 3 and 4 should match because of the name pattern
      assert.strictEqual(rule.match(spans[3]), true)
      assert.strictEqual(rule.match(spans[4]), true)
      assert.strictEqual(rule.match(spans[5]), false)
      assert.strictEqual(rule.match(spans[6]), false)
      assert.strictEqual(rule.match(spans[7]), false)
      assert.strictEqual(rule.match(spans[8]), false)
      assert.strictEqual(rule.match(spans[9]), false)
      assert.strictEqual(rule.match(spans[10]), false)
    })

    it('should consider missing name as match-all for span name', () => {
      rule = new SamplingRule({
        service: 'test',
      })

      assert.strictEqual(rule.match(spans[0]), true)
      assert.strictEqual(rule.match(spans[1]), true)
      assert.strictEqual(rule.match(spans[2]), true)
      assert.strictEqual(rule.match(spans[3]), true)
      assert.strictEqual(rule.match(spans[4]), true)
      assert.strictEqual(rule.match(spans[5]), true)
      assert.strictEqual(rule.match(spans[8]), true)
      assert.strictEqual(rule.match(spans[9]), true)
      assert.strictEqual(rule.match(spans[10]), true)
      // Should not match because of different service name
      assert.strictEqual(rule.match(spans[6]), false)
      assert.strictEqual(rule.match(spans[7]), false)
    })

    it('should use span service name tags where present', () => {
      rule = new SamplingRule({
        service: 'span-service',
      })

      assert.strictEqual(rule.match(spans[0]), false)
      assert.strictEqual(rule.match(spans[1]), false)
      assert.strictEqual(rule.match(spans[2]), false)
      assert.strictEqual(rule.match(spans[3]), false)
      assert.strictEqual(rule.match(spans[4]), false)
      assert.strictEqual(rule.match(spans[5]), false)
      assert.strictEqual(rule.match(spans[6]), true)
      assert.strictEqual(rule.match(spans[7]), true)
      assert.strictEqual(rule.match(spans[8]), false)
      assert.strictEqual(rule.match(spans[9]), false)
      assert.strictEqual(rule.match(spans[10]), false)
    })

    it('should match renamed spans', () => {
      rule = new SamplingRule({
        service: 'test',
        name: 'renamed',
      })

      assert.strictEqual(rule.match(spans[0]), false)
      assert.strictEqual(rule.match(spans[1]), false)
      assert.strictEqual(rule.match(spans[2]), false)
      assert.strictEqual(rule.match(spans[3]), false)
      assert.strictEqual(rule.match(spans[4]), false)
      assert.strictEqual(rule.match(spans[5]), false)
      assert.strictEqual(rule.match(spans[6]), false)
      assert.strictEqual(rule.match(spans[7]), false)
      assert.strictEqual(rule.match(spans[8]), true)
      assert.strictEqual(rule.match(spans[9]), false)
      assert.strictEqual(rule.match(spans[10]), false)
    })

    it('should match tag sets', () => {
      rule = new SamplingRule({
        tags: {
          tagged: 'yup',
          and: 'this',
        },
      })

      assert.strictEqual(rule.match(spans[0]), false)
      assert.strictEqual(rule.match(spans[1]), false)
      assert.strictEqual(rule.match(spans[2]), false)
      assert.strictEqual(rule.match(spans[3]), false)
      assert.strictEqual(rule.match(spans[4]), false)
      assert.strictEqual(rule.match(spans[5]), false)
      assert.strictEqual(rule.match(spans[6]), false)
      assert.strictEqual(rule.match(spans[7]), false)
      assert.strictEqual(rule.match(spans[8]), false)
      assert.strictEqual(rule.match(spans[9]), true)
      assert.strictEqual(rule.match(spans[10]), false)
    })

    it('should match numeric and boolean tag values by their string form', () => {
      spanContexts[9]._tags.retries = 0
      spanContexts[9]._tags.cached = false
      spanContexts[9]._tags.warm = true
      spanContexts[9]._tags.status = 200
      spanContexts[9]._tags.ratio = 1.5

      for (const tags of [{ retries: '0' }, { cached: 'false' }, { warm: 'true' }, { status: '2*' }]) {
        rule = new SamplingRule({ tags })

        assert.strictEqual(rule.match(spans[9]), true, JSON.stringify(tags))
        assert.strictEqual(rule.match(spans[8]), false, JSON.stringify(tags))
      }

      for (const tags of [{ retries: '1' }, { cached: 'true' }, { warm: 'false' }, { ratio: '1.5' }]) {
        rule = new SamplingRule({ tags })

        assert.strictEqual(rule.match(spans[9]), false, JSON.stringify(tags))
      }
    })

    it('should never match empty or null tag values', () => {
      spanContexts[9]._tags.empty = ''
      spanContexts[9]._tags.nothing = null

      for (const tags of [{ empty: '?*' }, { empty: '*' }, { nothing: 'null' }, { nothing: '*' }]) {
        rule = new SamplingRule({ tags })

        assert.strictEqual(rule.match(spans[9]), false, JSON.stringify(tags))
      }
    })

    it('should match resource name', () => {
      rule = new SamplingRule({
        resource: 'named',
      })

      assert.strictEqual(rule.match(spans[0]), false)
      assert.strictEqual(rule.match(spans[1]), false)
      assert.strictEqual(rule.match(spans[2]), false)
      assert.strictEqual(rule.match(spans[3]), false)
      assert.strictEqual(rule.match(spans[4]), false)
      assert.strictEqual(rule.match(spans[5]), false)
      assert.strictEqual(rule.match(spans[6]), false)
      assert.strictEqual(rule.match(spans[7]), false)
      assert.strictEqual(rule.match(spans[8]), false)
      assert.strictEqual(rule.match(spans[9]), false)
      assert.strictEqual(rule.match(spans[10]), true)
    })
  })

  describe('programmatic configuration', () => {
    it('should apply RegExp matchers through tracer.init()', () => {
      const drop = runProgrammaticRegExpRules(0)

      assert.strictEqual(drop.name[0], '-1')
      assert.strictEqual(drop.name[1], '-1')
      assert.strictEqual(drop.name[2], '2')
      assert.strictEqual(drop.service[0], '-1')
      assert.strictEqual(drop.service[1], '-1')
      assert.strictEqual(drop.service[2], '2')
      assert.strictEqual(drop.resource[0], '-1')
      assert.strictEqual(drop.resource[1], '-1')
      assert.strictEqual(drop.resource[2], '2')
      assert.strictEqual(drop.tag[0], '-1')
      assert.strictEqual(drop.tag[1], '-1')
      assert.strictEqual(drop.tag[2], '2')
      assert.strictEqual(drop.emptyTag[0], '-1')
      assert.strictEqual(drop.emptyTag[1], '2')

      const keep = runProgrammaticRegExpRules(1)

      assert.strictEqual(keep.name[0], '2')
      assert.strictEqual(keep.name[1], '2')
      assert.strictEqual(keep.name[2], '-1')
      assert.strictEqual(keep.service[0], '2')
      assert.strictEqual(keep.service[1], '2')
      assert.strictEqual(keep.service[2], '-1')
      assert.strictEqual(keep.resource[0], '2')
      assert.strictEqual(keep.resource[1], '2')
      assert.strictEqual(keep.resource[2], '-1')
      assert.strictEqual(keep.tag[0], '2')
      assert.strictEqual(keep.tag[1], '2')
      assert.strictEqual(keep.tag[2], '-1')
      assert.strictEqual(keep.emptyTag[0], '2')
      assert.strictEqual(keep.emptyTag[1], '-1')
    })
  })

  describe('sampleRate', () => {
    beforeEach(() => {
      sinon.stub(Math, 'random').returns(0.5)
    })

    afterEach(() => {
      Math.random.restore()
    })

    it('should sample on allowed sample rate', () => {
      rule = new SamplingRule({
        service: 'test',
        name: 'operation',
        sampleRate: 1.0,
        maxPerSecond: 1,
      })

      assert.strictEqual(rule.sample(new SpanContext({ traceId: id() })), true)
    })

    it('should not sample on non-allowed sample rate', () => {
      rule = new SamplingRule({
        service: 'test',
        name: 'operation',
        sampleRate: 0.3,
        maxPerSecond: 1,
      })

      assert.strictEqual(rule.sample(new SpanContext({ traceId: id('6148299799767393280', 10) })), false)
    })
  })

  describe('discard', () => {
    it('should default to false', () => {
      rule = new SamplingRule({ service: 'test' })

      assert.strictEqual(rule.discard, false)
    })

    it('should coerce a truthy value to a boolean', () => {
      rule = new SamplingRule({ service: 'test', discard: true })

      assert.strictEqual(rule.discard, true)
    })
  })

  describe('maxPerSecond', () => {
    it('should not create limiter without finite maxPerSecond', () => {
      rule = new SamplingRule({
        service: 'test',
        name: 'operation',
        sampleRate: 1.0,
      })

      assert.strictEqual(rule._limiter, undefined)
      assert.strictEqual(rule.maxPerSecond, undefined)
    })

    it('should create limiter with finite maxPerSecond', () => {
      rule = new SamplingRule({
        service: 'test',
        name: 'operation',
        sampleRate: 1.0,
        maxPerSecond: 123,
      })

      assert.notStrictEqual(rule._limiter, undefined)
      assert.strictEqual(rule.maxPerSecond, 123)
    })

    it('should not sample spans past the rate limit', () => {
      rule = new SamplingRule({
        service: 'test',
        name: 'operation',
        sampleRate: 1.0,
        maxPerSecond: 1,
      })

      const spanContext = new SpanContext({ traceId: id('2986627970102095326', 10) })

      assert.strictEqual(rule.sample(spanContext), true)
      assert.strictEqual(rule.sample(spanContext), false)
    })

    it('should distinguish probability and rate-limit rejections', () => {
      const probabilityRule = new SamplingRule({ sampleRate: 0 })
      const limitedRule = new SamplingRule({ sampleRate: 1, maxPerSecond: 0 })
      const spanContext = new SpanContext({ traceId: id('2986627970102095326', 10) })

      assert.strictEqual(probabilityRule.sample(spanContext, true), false)
      assert.strictEqual(limitedRule.sample(spanContext, true), undefined)
    })

    it('should allow unlimited rate limits', () => {
      rule = new SamplingRule({
        service: 'test',
        name: 'operation',
        sampleRate: 1.0,
      })

      for (let i = 0; i < 1e3; i++) {
        assert.strictEqual(rule.sample(new SpanContext({ traceId: id() })), true)
      }
    })

    it('should sample if enough time has elapsed', () => {
      rule = new SamplingRule({
        service: 'test',
        name: 'operation',
        sampleRate: 1.0,
        maxPerSecond: 1,
      })

      const clock = sinon.useFakeTimers({
        now: new Date(),
        toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'hrtime'],
      })
      assert.strictEqual(rule.sample(new SpanContext({ traceId: id() })), true)
      assert.strictEqual(rule.sample(new SpanContext({ traceId: id() })), false)
      clock.tick(1000)
      assert.strictEqual(rule.sample(new SpanContext({ traceId: id() })), true)
    })
  })
})
