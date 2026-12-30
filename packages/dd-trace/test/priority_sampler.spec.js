'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

require('./setup/core')
const ext = require('../../../ext')

const {
  SAMPLING_MECHANISM_DEFAULT,
  SAMPLING_MECHANISM_AGENT,
  SAMPLING_MECHANISM_RULE,
  SAMPLING_MECHANISM_MANUAL,
  SAMPLING_MECHANISM_REMOTE_USER,
  SAMPLING_MECHANISM_REMOTE_DYNAMIC,
  DECISION_MAKER_KEY,
  SAMPLING_MECHANISM_APPSEC,
  SAMPLING_MECHANISM_AI_GUARD,
  SAMPLING_KNUTH_RATE,
  TRACE_SOURCE_PROPAGATION_KEY,
} = require('../src/constants')
const { AI_GUARD, ASM } = require('../src/standalone/product')

const SERVICE_NAME = ext.tags.SERVICE_NAME
const SAMPLING_PRIORITY = ext.tags.SAMPLING_PRIORITY
const MANUAL_KEEP = ext.tags.MANUAL_KEEP
const MANUAL_DROP = ext.tags.MANUAL_DROP
const USER_REJECT = ext.priority.USER_REJECT
const AUTO_REJECT = ext.priority.AUTO_REJECT
const AUTO_KEEP = ext.priority.AUTO_KEEP
const USER_KEEP = ext.priority.USER_KEEP

describe('PrioritySampler', () => {
  let PrioritySampler
  let prioritySampler
  let SamplingRule
  let Sampler
  let sampler
  let context
  let span

  beforeEach(() => {
    context = {
      _tags: {
        'service.name': 'test',
        'resource.name': 'resource',
      },
      _sampling: {},
      _trace: {
        started: [],
        tags: {},
      },
      getTags () { return this._tags },
      getTag (key) { return this._tags[key] },
      setTag (key, value) { this._tags[key] = value },
      hasTag (key) { return key in this._tags },
    }

    span = {
      context: sinon.stub().returns(context),
    }

    context._trace.started.push(span)

    sampler = {
      isSampled: sinon.stub(),
      rate: sinon.stub().returns(0.5),
    }
    sampler.isSampled.onFirstCall().returns(true)
    sampler.isSampled.onSecondCall().returns(false)

    Sampler = sinon.stub()
    Sampler.withArgs(0).returns({
      isSampled: sinon.stub().returns(false),
      rate: sinon.stub().returns(0),
    })
    Sampler.withArgs(1).returns({
      isSampled: sinon.stub().returns(true),
      rate: sinon.stub().returns(1),
    })
    Sampler.withArgs(0.5).returns(sampler)

    SamplingRule = proxyquire('../src/sampling_rule', {
      './sampler': Sampler,
    })

    PrioritySampler = proxyquire('../src/priority_sampler', {
      './sampler': Sampler,
      './sampling_rule': SamplingRule,
    })

    prioritySampler = new PrioritySampler('test')
  })

  describe('validate', () => {
    it('should accept valid values', () => {
      assert.strictEqual(prioritySampler.validate(USER_REJECT), true)
      assert.strictEqual(prioritySampler.validate(AUTO_REJECT), true)
      assert.strictEqual(prioritySampler.validate(AUTO_KEEP), true)
      assert.strictEqual(prioritySampler.validate(USER_KEEP), true)
    })

    it('should not accept invalid values', () => {
      assert.strictEqual(prioritySampler.validate('foo'), false)
      assert.strictEqual(prioritySampler.validate(0.5), false)
      assert.strictEqual(prioritySampler.validate({}), false)
    })
  })

  describe('isSampled', () => {
    it('should sample by default', () => {
      assert.strictEqual(prioritySampler.isSampled(span), true)
      assert.strictEqual(context._trace['_dd.agent_psr'], undefined)
    })

    it('should not overwrite a committed manual decision while evaluating', () => {
      prioritySampler.setPriority(span, USER_REJECT)

      assert.strictEqual(prioritySampler.isSampled(span), true)
      assert.strictEqual(context._sampling.priority, USER_REJECT)
      assert.strictEqual(context._sampling.probabilityRate, undefined)
      assert.strictEqual(context._sampling.isProbabilityDecision, false)
    })

    it('should accept a span context', () => {
      assert.strictEqual(prioritySampler.isSampled(context), true)
    })

    it('should not record a rule decision while evaluating', () => {
      prioritySampler = new PrioritySampler('test', { DD_TRACE_SAMPLE_RATE: 0.5 })

      assert.strictEqual(prioritySampler.isSampled(span), true)
      assert.strictEqual(context._trace['_dd.rule_psr'], undefined)
    })
  })

  describe('sample', () => {
    it('should set the correct priority by default', () => {
      prioritySampler.sample(span)

      assert.strictEqual(context._sampling.priority, AUTO_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_DEFAULT)
    })

    it('should set the priority from the corresponding tag', () => {
      context._tags[SAMPLING_PRIORITY] = `${USER_KEEP}`

      prioritySampler.sample(span)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_MANUAL)
    })

    it('should freeze the sampling priority once set', () => {
      prioritySampler.sample(span)

      context._tags[SAMPLING_PRIORITY] = `${USER_KEEP}`

      prioritySampler.sample(span)

      assert.strictEqual(context._sampling.priority, AUTO_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_DEFAULT)
    })

    it('should accept a span context', () => {
      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, AUTO_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_DEFAULT)
    })

    it('should support manual keep', () => {
      context._tags[MANUAL_KEEP] = undefined

      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_MANUAL)
    })

    it('should support manual drop', () => {
      context._tags[MANUAL_DROP] = undefined

      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_REJECT)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_MANUAL)
    })

    it('should support opentracing keep', () => {
      context._tags['sampling.priority'] = 1

      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_MANUAL)
    })

    it('should support opentracing drop', () => {
      context._tags['sampling.priority'] = 0

      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_REJECT)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_MANUAL)
    })

    it('should support a global sample rate', () => {
      prioritySampler = new PrioritySampler('test', { DD_TRACE_SAMPLE_RATE: 0.5 })
      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_KEEP)

      delete context._sampling.priority

      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_REJECT)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_RULE)
    })

    it('should support a rule-based sampling', () => {
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLING_RULES: [
          { sampleRate: 0, service: 'foo', resource: /res.*/ },
          { sampleRate: 1, service: 'test', resource: /res.*/ },
        ],
      })
      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_RULE)
    })

    it('should mark the context for discard when a discard=true rule rejects the trace', () => {
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLING_RULES: [
          { sampleRate: 0, service: 'test', resource: /res.*/, discard: true },
        ],
      })
      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_REJECT)
      assert.strictEqual(context._sampling.discard, true)
    })

    it('should mark the context for discard when a discard=true rule keeps the trace (but not actually drop)', () => {
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLING_RULES: [
          { sampleRate: 1, service: 'test', resource: /res.*/, discard: true },
        ],
      })
      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.discard, true)
    })

    it('should not mark the context for discard when the rejecting rule has discard=false', () => {
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLING_RULES: [
          { sampleRate: 0, service: 'foo', resource: /res.*/ },
          { sampleRate: 0, service: 'test', resource: /res.*/ },
        ],
      })
      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_REJECT)
      assert.strictEqual(context._sampling.discard, undefined)
    })

    it('should support a customer-defined remote configuration sampling', () => {
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLING_RULES: [
          { sampleRate: 1, service: 'test', resource: /res.*/, provenance: 'customer' },
        ],
      })
      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_REMOTE_USER)
    })

    it('should support a dynamic remote configuration sampling', () => {
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLING_RULES: [
          { sampleRate: 0, service: 'test', resource: /res.*/, provenance: 'dynamic' },
        ],
      })
      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_REJECT)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_REMOTE_DYNAMIC)
    })

    it('should validate JSON rule into an array', () => {
      context._name = 'test'
      context._tags['service.name'] = 'test'

      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLING_RULES: {
          name: 'test',
          sampleRate: 0,
        },
      })

      // Should not throw
      prioritySampler.sample(context)
      assert.strictEqual(context._sampling.priority, USER_REJECT)
    })

    it('should validate and ignore non-JSON sampling rules', () => {
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLING_RULES: 5,
      })

      // Should not throw
      prioritySampler.sample(context)
      assert.strictEqual(context._sampling.priority, AUTO_KEEP)
    })

    it('should default to no rules if rules are set to null', () => {
      prioritySampler = new PrioritySampler('test', { DD_TRACE_SAMPLING_RULES: null })

      prioritySampler.sample(context)
      assert.strictEqual(context._sampling.priority, AUTO_KEEP)
    })

    it('should fallback to the global sample rate', () => {
      context._name = 'foo'

      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLE_RATE: 1,
        DD_TRACE_SAMPLING_RULES: [
          { sampleRate: 0, name: 'bar' },
        ],
      })
      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_RULE)
    })

    it('should support a rate limit', () => {
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLE_RATE: 1,
        DD_TRACE_RATE_LIMIT: 1,
      })
      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_RULE)

      delete context._sampling.priority

      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_REJECT)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_RULE)
    })

    it('should support a global rate limit', () => {
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLE_RATE: 1,
        DD_TRACE_RATE_LIMIT: 1,
        DD_TRACE_SAMPLING_RULES: [{
          service: 'test',
          sampleRate: 1,
          rateLimit: 1000,
        }],
      })
      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_RULE)

      delete context._sampling.priority

      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_REJECT)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_RULE)
    })

    it('should support disabling the rate limit', () => {
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLE_RATE: 1,
        DD_TRACE_RATE_LIMIT: -1,
      })
      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, 3)

      delete context._sampling.priority

      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, 3)
    })

    it('should preserve probability metadata when the rate limiter allows a trace', () => {
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLING_RULES: [{ service: 'test', sampleRate: 1 }],
        DD_TRACE_RATE_LIMIT: 1,
      })
      sinon.stub(prioritySampler._limiter, 'isAllowed').returns(true)
      sinon.stub(prioritySampler._limiter, 'effectiveRate').returns(0.5)

      prioritySampler.sample(context)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.isProbabilityDecision, undefined)
      assert.strictEqual(context._trace['_dd.rule_psr'], 1)
      assert.strictEqual(context._trace['_dd.limit_psr'], 0.5)
    })

    it('should add metrics for agent sample rate', () => {
      prioritySampler.sample(span)

      assert.strictEqual(context._trace['_dd.agent_psr'], 1)
    })

    it('should add metrics for rule sample rate', () => {
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLE_RATE: 0,
      })
      prioritySampler.sample(span)

      assert.strictEqual(context._trace['_dd.rule_psr'], 0)
      assert.ok(!('_dd.limit_psr' in context._trace))
    })

    it('should add metrics for rate limiter sample rate', () => {
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLE_RATE: 0.5,
        DD_TRACE_RATE_LIMIT: 1,
      })
      prioritySampler.sample(span)

      assert.strictEqual(context._trace['_dd.rule_psr'], 0.5)
      assert.strictEqual(context._trace['_dd.limit_psr'], 1)
    })

    it('should not set _dd.p.ksr tag for default sampling mechanism', () => {
      prioritySampler.sample(span)

      assert.strictEqual(context._trace.tags[SAMPLING_KNUTH_RATE], undefined)
    })

    it('should set _dd.p.ksr tag for agent sampling with explicit rates', () => {
      prioritySampler.update({
        'service:test,env:test': 0.5,
      })
      prioritySampler.sample(span)

      assert.strictEqual(context._trace.tags[SAMPLING_KNUTH_RATE], '0.5')
    })

    it('should set _dd.p.ksr tag for rule-based sampling', () => {
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLE_RATE: 0.5,
      })
      prioritySampler.sample(span)

      assert.strictEqual(context._trace.tags[SAMPLING_KNUTH_RATE], '0.5')
    })

    it('should set _dd.p.ksr tag for rule-based sampling with rate 0', () => {
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLE_RATE: 0,
      })
      prioritySampler.sample(span)

      assert.strictEqual(context._trace.tags[SAMPLING_KNUTH_RATE], '0')
    })

    it('should set _dd.p.ksr tag for rate 1.0 as "1"', () => {
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLE_RATE: 1.0,
      })
      prioritySampler.sample(span)

      assert.strictEqual(context._trace.tags[SAMPLING_KNUTH_RATE], '1')
    })

    it('should set _dd.p.ksr tag as a string type', () => {
      prioritySampler.update({
        'service:test,env:test': 0.5,
      })
      prioritySampler.sample(span)

      assert.strictEqual(typeof context._trace.tags[SAMPLING_KNUTH_RATE], 'string')
    })

    it('should format _dd.p.ksr with decimal notation for very small rates', () => {
      Sampler.withArgs(0.000001).returns({
        isSampled: sinon.stub().returns(true),
        rate: sinon.stub().returns(0.000001),
      })
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLE_RATE: 0.000001,
      })
      prioritySampler.sample(span)

      assert.strictEqual(context._trace.tags[SAMPLING_KNUTH_RATE], '0.000001')
    })

    it('should round _dd.p.ksr to zero when rate is below 6 decimal precision', () => {
      Sampler.withArgs(0.0000001).returns({
        isSampled: sinon.stub().returns(true),
        rate: sinon.stub().returns(0.0000001),
      })
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLE_RATE: 0.0000001,
      })
      prioritySampler.sample(span)

      assert.strictEqual(context._trace.tags[SAMPLING_KNUTH_RATE], '0')
    })

    it('should round _dd.p.ksr up to 0.000001 when rate rounds up', () => {
      Sampler.withArgs(0.00000051).returns({
        isSampled: sinon.stub().returns(true),
        rate: sinon.stub().returns(0.00000051),
      })
      prioritySampler = new PrioritySampler('test', {
        DD_TRACE_SAMPLE_RATE: 0.00000051,
      })
      prioritySampler.sample(span)

      assert.strictEqual(context._trace.tags[SAMPLING_KNUTH_RATE], '0.000001')
    })

    it('should not set _dd.p.ksr tag for manual sampling', () => {
      context._tags[MANUAL_KEEP] = undefined

      prioritySampler.sample(context)

      assert.strictEqual(context._trace.tags[SAMPLING_KNUTH_RATE], undefined)
    })

    it('should ignore empty span', () => {
      prioritySampler.sample()
      prioritySampler.sample()
    })

    it('should support manual only sampling', () => {
      prioritySampler.sample(span, false)

      assert.strictEqual(context._sampling.priority, undefined)
      assert.strictEqual(context._sampling.mechanism, undefined)
    })

    it('should support noop spans', () => {
      context._trace.started.length = 0

      prioritySampler.sample(span)

      assert.strictEqual(context._sampling.priority, undefined)
      assert.strictEqual(context._sampling.mechanism, undefined)
    })

    it('should set the decision maker tag', () => {
      prioritySampler.sample(span)

      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], '-0')
    })

    it('should not alter the decision maker tag', () => {
      context._trace.tags[DECISION_MAKER_KEY] = '-3'
      context._sampling.priority = 1

      prioritySampler.sample(span)

      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], '-3')
    })

    it('should clear the decision maker tag when dropping a previously kept trace', () => {
      prioritySampler.setPriority(span, USER_KEEP)
      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], '-4')

      prioritySampler.setPriority(span, USER_REJECT)

      assert.strictEqual(context._sampling.priority, USER_REJECT)
      // Cleared to undefined (not deleted) so trace.tags stays in fast mode;
      // the key remains present but reads undefined and is not emitted.
      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], undefined)
    })

    it('should not crash on prototype-free tags objects', () => {
      context._tags = Object.create(null)

      prioritySampler.sample(span)
    })
  })

  describe('setPriorityFromTags', () => {
    it('should let a manual sampling tag override an automatic decision', () => {
      prioritySampler.sample(span)
      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], '-0')

      prioritySampler.setPriorityFromTags(span, { [SAMPLING_PRIORITY]: `${USER_KEEP}` })

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_MANUAL)
      assert.strictEqual(context._sampling.isProbabilityDecision, false)
      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], '-4')
    })

    it('should ignore a disabled manual sampling tag', () => {
      prioritySampler.setPriorityFromTags(span, { [MANUAL_KEEP]: false })

      assert.strictEqual(context._sampling.priority, undefined)
    })

    it('should ignore invalid sampling priority values after an automatic decision', () => {
      prioritySampler.sample(span)

      for (const value of [1n, Symbol('priority')]) {
        prioritySampler.setPriorityFromTags(span, { [SAMPLING_PRIORITY]: value })
      }

      assert.strictEqual(context._sampling.priority, AUTO_KEEP)
    })

    it('should not let a manual tag override an AppSec force-keep', () => {
      prioritySampler.setPriority(span, USER_KEEP, ASM)
      prioritySampler.isSampled(span)

      prioritySampler.setPriorityFromTags(span, { [MANUAL_DROP]: true })

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_APPSEC)
      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], '-5')
    })
    it('should apply precedence within the supplied sampling tags', () => {
      prioritySampler.setPriorityFromTags(span, {
        [MANUAL_KEEP]: false,
        [MANUAL_DROP]: true,
        [SAMPLING_PRIORITY]: USER_KEEP,
      })

      assert.strictEqual(context._sampling.priority, USER_REJECT)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_MANUAL)
      assert.strictEqual(context._sampling.isProbabilityDecision, false)
    })

    it('should not let manual tags override an AI Guard force-keep', () => {
      prioritySampler = new PrioritySampler('test', { DD_TRACE_SAMPLE_RATE: 1 })
      prioritySampler.setPriority(span, USER_KEEP, AI_GUARD)
      prioritySampler.isSampled(span)

      prioritySampler.setPriorityFromTags(span, { [MANUAL_DROP]: true })

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_AI_GUARD)
      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], '-13')
    })
  })

  describe('update', () => {
    let rootSpan
    let rootContext

    beforeEach(() => {
      rootContext = {
        ...context,
        _tags: {
          ...context._tags,
        },
      }

      rootSpan = {
        context: sinon.stub().returns(rootContext),
      }

      rootContext._trace.started.unshift(rootSpan)
    })

    it('should update the default rate', () => {
      prioritySampler.update({
        'service:,env:': AUTO_REJECT,
      })

      prioritySampler.sample(span)

      assert.strictEqual(context._sampling.priority, AUTO_REJECT)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_AGENT)
    })

    it('should update service rates', () => {
      rootContext._tags[SERVICE_NAME] = 'foo'
      context._tags[SERVICE_NAME] = 'bar'

      prioritySampler.update({
        'service:foo,env:test': AUTO_REJECT,
      })

      prioritySampler.sample(span)

      assert.strictEqual(context._sampling.priority, AUTO_REJECT)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_AGENT)
    })
  })

  describe('setPriority', () => {
    it('should set sampling priority and default mechanism', () => {
      prioritySampler.setPriority(span, USER_KEEP)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_MANUAL)
    })

    it('should set sampling priority and mechanism', () => {
      prioritySampler.setPriority(span, USER_KEEP, ASM)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_APPSEC)
    })

    it('should filter out invalid priorities', () => {
      prioritySampler.setPriority(span, 42)

      assert.strictEqual(context._sampling.priority, undefined)
      assert.strictEqual(context._sampling.mechanism, undefined)
    })

    it('should add decision maker tag if not set before', () => {
      prioritySampler.setPriority(span, USER_KEEP, ASM)

      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], '-5')
    })

    it('should set sampling priority if no product is provided', () => {
      prioritySampler.setPriority(span, USER_KEEP)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_MANUAL)
    })

    it('should override previous priority and decision maker tag', () => {
      prioritySampler.sample(span)

      prioritySampler.setPriority(span, USER_KEEP, ASM)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_APPSEC)
      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], '-5')
      assert.strictEqual(context._trace.tags[TRACE_SOURCE_PROPAGATION_KEY], '02')
    })

    it('should set _dd.p.dm and _dd.p.ts when AI Guard keeps a trace with no prior decision', () => {
      prioritySampler.setPriority(span, USER_KEEP, AI_GUARD)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_AI_GUARD)
      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], '-13')
      assert.strictEqual(context._trace.tags[TRACE_SOURCE_PROPAGATION_KEY], '20')
    })

    it('should replace an upstream _dd.p.dm and set _dd.p.ts when AI Guard keeps a trace', () => {
      context._sampling.priority = AUTO_KEEP
      context._trace.tags[DECISION_MAKER_KEY] = '-0'

      prioritySampler.setPriority(span, USER_KEEP, AI_GUARD)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_AI_GUARD)
      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], '-13')
      assert.strictEqual(context._trace.tags[TRACE_SOURCE_PROPAGATION_KEY], '20')
    })

    it('should replace a local auto-sampling _dd.p.dm and set _dd.p.ts when AI Guard keeps a trace', () => {
      prioritySampler.sample(span)
      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], '-0')

      prioritySampler.setPriority(span, USER_KEEP, AI_GUARD)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_AI_GUARD)
      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], '-13')
      assert.strictEqual(context._trace.tags[TRACE_SOURCE_PROPAGATION_KEY], '20')
    })

    it('should replace an earlier ASM _dd.p.dm and combine _dd.p.ts bits when AI Guard keeps a trace', () => {
      prioritySampler.setPriority(span, USER_KEEP, ASM)
      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], '-5')
      assert.strictEqual(context._trace.tags[TRACE_SOURCE_PROPAGATION_KEY], '02')

      prioritySampler.setPriority(span, USER_KEEP, AI_GUARD)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_AI_GUARD)
      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], '-13')
      assert.strictEqual(context._trace.tags[TRACE_SOURCE_PROPAGATION_KEY], '22')
    })

    it('should replace an earlier AI Guard _dd.p.dm and combine _dd.p.ts bits when ASM keeps a trace', () => {
      prioritySampler.setPriority(span, USER_KEEP, AI_GUARD)
      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], '-13')
      assert.strictEqual(context._trace.tags[TRACE_SOURCE_PROPAGATION_KEY], '20')

      prioritySampler.setPriority(span, USER_KEEP, ASM)

      assert.strictEqual(context._sampling.priority, USER_KEEP)
      assert.strictEqual(context._sampling.mechanism, SAMPLING_MECHANISM_APPSEC)
      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], '-5')
      assert.strictEqual(context._trace.tags[TRACE_SOURCE_PROPAGATION_KEY], '22')
    })

    it('should not set _dd.p.ts when product is not provided', () => {
      prioritySampler.setPriority(span, USER_KEEP)

      assert.strictEqual(context._trace.tags[TRACE_SOURCE_PROPAGATION_KEY], undefined)
    })

    it('should not set _dd.p.ts on invalid priorities', () => {
      prioritySampler.setPriority(span, 42, AI_GUARD)

      assert.strictEqual(context._sampling.priority, undefined)
      assert.strictEqual(context._trace.tags[TRACE_SOURCE_PROPAGATION_KEY], undefined)
    })

    it('should not set _dd.p.ts when priority is a reject', () => {
      prioritySampler.setPriority(span, USER_REJECT, AI_GUARD)
      assert.strictEqual(context._trace.tags[TRACE_SOURCE_PROPAGATION_KEY], undefined)

      prioritySampler.setPriority(span, AUTO_REJECT, ASM)
      assert.strictEqual(context._trace.tags[TRACE_SOURCE_PROPAGATION_KEY], undefined)
    })

    it('should ignore noop spans', () => {
      context._trace.started[0] = undefined // noop

      prioritySampler.setPriority(span, USER_KEEP, ASM)

      assert.strictEqual(context._sampling.priority, undefined)
      assert.strictEqual(context._sampling.mechanism, undefined)
      assert.strictEqual(context._trace.tags[DECISION_MAKER_KEY], undefined)
      assert.strictEqual(context._trace.tags[TRACE_SOURCE_PROPAGATION_KEY], undefined)
    })
  })

  describe('keepTrace', () => {
    it('should not fail if no _prioritySampler', () => {
      PrioritySampler.keepTrace(span, SAMPLING_MECHANISM_APPSEC)
    })

    it('should call setPriority with span USER_KEEP and mechanism', () => {
      const setPriority = sinon.stub(prioritySampler, 'setPriority')

      span._prioritySampler = prioritySampler

      PrioritySampler.keepTrace(span, SAMPLING_MECHANISM_APPSEC)

      sinon.assert.calledOnceWithExactly(setPriority, span, USER_KEEP, SAMPLING_MECHANISM_APPSEC)
    })
  })
})
