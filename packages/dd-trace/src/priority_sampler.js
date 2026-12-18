'use strict'

const {
  tags: {
    MANUAL_KEEP,
    MANUAL_DROP,
    SAMPLING_PRIORITY,
    SERVICE_NAME,
  },
  priority: {
    AUTO_REJECT,
    AUTO_KEEP,
    USER_REJECT,
    USER_KEEP,
  },
} = require('../../../ext')
const { getPendingResource } = require('./http-resource')
const log = require('./log')
const RateLimiter = require('./rate_limiter')
const Sampler = require('./sampler')
const { setSamplingRules } = require('./startup-log')
const SamplingRule = require('./sampling_rule')
const { formatKnuthRate } = require('./util')

const {
  SAMPLING_MECHANISM_DEFAULT,
  SAMPLING_MECHANISM_AGENT,
  SAMPLING_MECHANISM_RULE,
  SAMPLING_MECHANISM_MANUAL,
  SAMPLING_MECHANISM_APPSEC,
  SAMPLING_MECHANISM_REMOTE_USER,
  SAMPLING_MECHANISM_REMOTE_DYNAMIC,
  SAMPLING_MECHANISM_AI_GUARD,
  SAMPLING_RULE_DECISION,
  SAMPLING_LIMIT_DECISION,
  SAMPLING_AGENT_DECISION,
  DECISION_MAKER_KEY,
  SAMPLING_KNUTH_RATE,
} = require('./constants')

const DEFAULT_KEY = 'service:,env:'

const defaultSampler = new Sampler(AUTO_KEEP)

/**
 * Returns whether a product has already force-kept the trace.
 *
 * @param {import('./opentracing/span_context')} context
 */
function isProductForceKeep (context) {
  const { priority, mechanism } = context._sampling
  return priority === USER_KEEP &&
    (mechanism === SAMPLING_MECHANISM_APPSEC || mechanism === SAMPLING_MECHANISM_AI_GUARD)
}

/**
 * PrioritySampler is responsible for determining whether a span should be sampled
 * based on various rules, rate limits, and priorities. It supports manual and
 * automatic sampling mechanisms and integrates with Datadog's tracing system.
 *
 * @class PrioritySampler
 * @typedef {import('./opentracing/span')} DatadogSpan
 * @typedef {import('./opentracing/span_context')} DatadogSpanContext
 * @typedef {{ id: number, mechanism?: number }} Product
 * @typedef {2|-1|1|0} SamplingPriority Empirically defined sampling priorities.
 * @typedef {import('./sampling_rule')|Record<string, unknown>} SamplingRuleLike
 */
class PrioritySampler {
  #samplesPendingResources = false

  /**
   * Creates an instance of PrioritySampler.
   *
   * @typedef {object} SamplingConfig
   * @property {number} [DD_TRACE_SAMPLE_RATE] - The default sample rate for traces.
   * @property {string} [provenance] - Optional rule provenance ("customer" or "dynamic").
   * @property {number} [DD_TRACE_RATE_LIMIT=100] - The maximum number of traces to sample per second.
   * @property {SamplingRuleLike[]} [DD_TRACE_SAMPLING_RULES] - Sampling rules or configs.
   *
   * @param {string} env - The environment name (e.g., "production", "staging").
   * @param {SamplingConfig} [config] - The configuration object for sampling.
   */
  constructor (env, config) {
    this.configure(env, config)
    this.update({})
  }

  /**
   *
   * @param {string} env
   * @param {SamplingConfig} config
   */
  configure (env, config = {}) {
    const {
      DD_TRACE_SAMPLE_RATE: sampleRate,
      DD_TRACE_RATE_LIMIT: rateLimit = 100,
      DD_TRACE_SAMPLING_RULES: rules,
      provenance,
    } = config
    this._env = env
    this._rules = this.#normalizeRules(rules || [], sampleRate, rateLimit, provenance)
    this.#samplesPendingResources = this._rules.some(rule => rule.canKeepFromPendingResource())
    this._limiter = new RateLimiter(rateLimit)

    log.trace(env, config)
    setSamplingRules(this._rules)
  }

  hasPendingResourceRules () {
    return this.#samplesPendingResources
  }

  /**
   * @param {DatadogSpan} span
   */
  isSampled (span) {
    const priority = this._getPriorityFromAuto(span)
    log.trace(span)
    return priority === USER_KEEP || priority === AUTO_KEEP
  }

  /**
   * Assigns a sampling priority to a span if not already set.
   *
   * @param {DatadogSpan} span
   * @param {boolean} [auto] - Whether to use automatic sampling if no manual tags are present.
   */
  sample (span, auto = true) {
    if (!span) return

    const context = this._getContext(span)
    const root = context._trace.started[0]

    // TODO: remove the decision maker tag when priority is less than AUTO_KEEP
    if (context._sampling.priority !== undefined || !root) return // noop span

    log.trace(span, auto)

    const tag = this._getPriorityFromTags(context.getTags(), context)

    if (this.validate(tag)) {
      context._sampling.mechanism = SAMPLING_MECHANISM_MANUAL
      this._recordDecision(context, tag)
    } else if (auto) {
      this.decideFromAuto(root)
    } else {
      return
    }

    this.#addDecisionMaker(root)
  }

  /**
   * Applies manual sampling tags from a supplied tag collection using their defined precedence.
   *
   * @param {DatadogSpan} span
   * @param {Record<string, unknown>} tags
   */
  setPriorityFromTags (span, tags) {
    if (!span) return

    const context = this._getContext(span)
    if (isProductForceKeep(context)) return

    const priority = this._getPriorityFromTags(tags, context)
    if (this.validate(priority)) this.setPriority(span, priority)
  }

  /**
   * Updates agent-provided sampling rates keyed by `service:,env:`.
   *
   * @param {Record<string, number>} rates
   */
  update (rates) {
    const samplers = {}

    for (const key of Object.keys(rates)) {
      samplers[key] = new Sampler(rates[key])
    }

    samplers[DEFAULT_KEY] ||= defaultSampler

    this._samplers = samplers

    log.trace(rates)
  }

  /**
   * Validates that a sampling priority value is one of the allowed constants.
   *
   * @param {SamplingPriority|undefined} samplingPriority
   */
  validate (samplingPriority) {
    switch (samplingPriority) {
      case USER_REJECT:
      case USER_KEEP:
      case AUTO_REJECT:
      case AUTO_KEEP:
        return true
      default:
        return false
    }
  }

  /**
   * Explicitly sets the priority and mechanism for the span's trace.
   *
   * @param {DatadogSpan} span
   * @param {SamplingPriority} samplingPriority
   * @param {Product} [product]
   */
  setPriority (span, samplingPriority, product) {
    if (!span || !this.validate(samplingPriority)) return

    const context = this._getContext(span)
    const root = context._trace.started[0]

    if (!root) {
      log.error('Skipping the setPriority on noop span')
      return // noop span
    }

    const mechanism = product?.mechanism ?? SAMPLING_MECHANISM_MANUAL
    context._sampling.mechanism = mechanism
    this._recordDecision(context, samplingPriority)

    log.trace(span, samplingPriority, mechanism)

    this.#addDecisionMaker(root, product === undefined)
  }

  /**
   * Returns the span context, accepting either a span or a span context.
   *
   * @param {DatadogSpan|DatadogSpanContext} span
   * @returns {DatadogSpanContext}
   */
  _getContext (span) {
    return typeof /** @type {DatadogSpan} */ (span).context === 'function'
      ? /** @type {DatadogSpan} */ (span).context()
      : /** @type {DatadogSpanContext} */ (span)
  }

  /**
   * Evaluates and records an automatic sampling decision.
   *
   * @param {DatadogSpan} span
   * @returns {SamplingPriority}
   */
  decideFromAuto (span) {
    const context = this._getContext(span)
    let limitAllowed

    // A downstream reply can change the route. Use the pending resource only for an admitted keep.
    const resource = this.#samplesPendingResources ? getPendingResource(context) : undefined
    if (resource !== undefined) {
      const pendingRule = this.#findRule(span, resource)
      if (pendingRule?.canKeepFromPendingResource() && pendingRule.sample(context, true) === true) {
        limitAllowed = this._limiter.isAllowed()
        if (limitAllowed) {
          this.#setMatchedRuleMetadata(context, pendingRule, true)
          this._isSampledByRateLimit(context, limitAllowed)
          context._sampling.priority = USER_KEEP
          return USER_KEEP
        }
      }
    }

    const rule = this.#findRule(span)
    const priority = rule
      ? this.#getPriorityByRule(context, rule, true, limitAllowed)
      : this.#getPriorityByAgent(context, true)

    context._sampling.priority = priority
    return priority
  }

  /**
   * Computes priority using rules and agent rates when no manual tag is present.
   *
   * @param {DatadogSpan} span
   * @returns {SamplingPriority}
   */
  _getPriorityFromAuto (span) {
    const context = this._getContext(span)
    const rule = this.#findRule(span)

    return rule
      ? this.#getPriorityByRule(context, rule, false)
      : this.#getPriorityByAgent(context, false)
  }

  /**
   * Converts one sampling tag into a user priority.
   *
   * @param {string} key
   * @param {unknown} value
   * @param {DatadogSpanContext} _context
   * @returns {SamplingPriority|undefined}
   */
  _getPriorityFromTag (key, value, _context) {
    if (key === MANUAL_KEEP && value !== false) {
      return USER_KEEP
    } else if (key === MANUAL_DROP && value !== false) {
      return USER_REJECT
    } else if (key === SAMPLING_PRIORITY && (typeof value === 'number' || typeof value === 'string')) {
      const priority = Math.trunc(/** @type {number} */ (value))

      if (priority === 1 || priority === 2) {
        return USER_KEEP
      } else if (priority === 0 || priority === -1) {
        return USER_REJECT
      }
    }
  }

  /**
   * Computes priority from manual sampling tags if present.
   * Calls the overridable single-tag conversion so specialized samplers retain their filtering rules.
   *
   * @param {Record<string, unknown>} tags
   * @param {DatadogSpanContext} _context
   * @returns {SamplingPriority|undefined}
   */
  _getPriorityFromTags (tags, _context) {
    if (!Object.hasOwn(tags, MANUAL_KEEP) && !Object.hasOwn(tags, MANUAL_DROP)) {
      const priority = tags[SAMPLING_PRIORITY]
      if (priority !== undefined) return this._getPriorityFromTag(SAMPLING_PRIORITY, priority, _context)
      return
    }

    return this.#getPriorityFromManualTags(tags, _context)
  }

  /**
   * Computes priority when at least one manual keep/drop tag is present.
   * Value checks cover the common case; own-property checks preserve undefined-valued manual tags.
   *
   * @param {Record<string, unknown>} tags
   * @param {DatadogSpanContext} context
   * @returns {SamplingPriority|undefined}
   */
  #getPriorityFromManualTags (tags, context) {
    const manualKeep = tags[MANUAL_KEEP]
    if (manualKeep !== undefined || Object.hasOwn(tags, MANUAL_KEEP)) {
      const priority = this._getPriorityFromTag(MANUAL_KEEP, manualKeep, context)
      if (priority !== undefined) return priority
    }

    const manualDrop = tags[MANUAL_DROP]
    if (manualDrop !== undefined || Object.hasOwn(tags, MANUAL_DROP)) {
      const priority = this._getPriorityFromTag(MANUAL_DROP, manualDrop, context)
      if (priority !== undefined) return priority
    }
    const priority = tags[SAMPLING_PRIORITY]
    if (priority !== undefined) return this._getPriorityFromTag(SAMPLING_PRIORITY, priority, context)
  }

  /**
   * Applies a matching rule and rate limit to compute the sampling priority.
   *
   * @param {DatadogSpanContext} context
   * @param {import('./sampling_rule')} rule
   * @param {boolean} recordDecision
   * @param {boolean} [limitAllowed]
   * @returns {SamplingPriority}
   */
  #getPriorityByRule (context, rule, recordDecision, limitAllowed) {
    this.#setMatchedRuleMetadata(context, rule, recordDecision)
    const sampled = rule.sample(context, true)
    if (sampled !== true) {
      if (recordDecision && sampled === undefined) this._recordDecisionMetadata(context)
      return USER_REJECT
    }

    if (!this._isSampledByRateLimit(context, limitAllowed)) {
      // The limiter makes only rejected traces non-probabilistic; allowed traces retain the rule probability.
      if (recordDecision) this._recordDecisionMetadata(context)
      return USER_REJECT
    }

    return USER_KEEP
  }

  /**
   * @param {DatadogSpanContext} context
   * @param {import('./sampling_rule')} rule
   * @param {boolean} recordDecision
   */
  #setMatchedRuleMetadata (context, rule, recordDecision) {
    if (recordDecision) context._trace[SAMPLING_RULE_DECISION] = rule.sampleRate
    context._trace.tags[SAMPLING_KNUTH_RATE] = formatKnuthRate(rule.sampleRate)
    if (recordDecision) {
      context._sampling.mechanism = SAMPLING_MECHANISM_RULE
      if (rule.provenance === 'customer') {
        context._sampling.mechanism = SAMPLING_MECHANISM_REMOTE_USER
      } else if (rule.provenance === 'dynamic') {
        context._sampling.mechanism = SAMPLING_MECHANISM_REMOTE_DYNAMIC
      }
    }

    if (rule.discard) {
      context._sampling.discard = true
    }
  }

  /**
   * Checks if the rate limiter allows sampling for the current window and
   * records the effective rate on the trace.
   *
   * @param {DatadogSpanContext} context
   * @param {boolean} [allowed]
   */
  _isSampledByRateLimit (context, allowed = this._limiter.isAllowed()) {
    context._trace[SAMPLING_LIMIT_DECISION] = this._limiter.effectiveRate()

    return allowed
  }

  /**
   * Computes priority using agent-provided sampling rates.
   *
   * @param {DatadogSpanContext} context
   * @param {boolean} recordDecision
   * @returns {SamplingPriority}
   */
  #getPriorityByAgent (context, recordDecision) {
    const key = `service:${context.getTag(SERVICE_NAME)},env:${this._env}`
    // TODO: Change underscored properties to private ones.
    const sampler = this._samplers[key] || this._samplers[DEFAULT_KEY]

    const rate = sampler.rate()
    if (recordDecision) context._trace[SAMPLING_AGENT_DECISION] = rate

    if (sampler === defaultSampler) {
      if (recordDecision) context._sampling.mechanism = SAMPLING_MECHANISM_DEFAULT
    } else {
      context._trace.tags[SAMPLING_KNUTH_RATE] = formatKnuthRate(rate)
      if (recordDecision) context._sampling.mechanism = SAMPLING_MECHANISM_AGENT
    }

    return sampler.isSampled(context) ? AUTO_KEEP : AUTO_REJECT
  }

  /**
   * Records that a sampling decision does not represent a probability.
   *
   * @param {DatadogSpanContext} context
   */
  _recordDecisionMetadata (context) {
    context._sampling.isProbabilityDecision = false
  }

  /**
   * Records a local non-probability sampling decision.
   *
   * @param {DatadogSpanContext} context
   * @param {SamplingPriority} priority
   * @returns {SamplingPriority}
   */
  _recordDecision (context, priority) {
    context._sampling.priority = priority
    this._recordDecisionMetadata(context)
    return priority
  }

  /**
   * Tags the trace with a decision maker when priority is keep, or removes it otherwise.
   *
   * @param {DatadogSpan} span
   * @param {boolean} [overwrite]
   */
  #addDecisionMaker (span, overwrite = false) {
    const context = span.context()
    const trace = context._trace
    const priority = context._sampling.priority
    const mechanism = context._sampling.mechanism

    if (priority >= AUTO_KEEP) {
      if (overwrite || !trace.tags[DECISION_MAKER_KEY]) {
        trace.tags[DECISION_MAKER_KEY] = `-${mechanism}`
      }
    } else if (trace.tags[DECISION_MAKER_KEY] !== undefined) {
      // Clear by assigning undefined rather than deleting: `delete` drops
      // trace.tags into V8 dictionary (slow) mode for the per-trace extract
      // and propagation scans that follow. Both skip undefined values, so the
      // emitted meta and injected headers are unchanged.
      trace.tags[DECISION_MAKER_KEY] = undefined
    }
  }

  /**
   * Normalizes rule inputs to SamplingRule instances, applying defaults.
   *
   * @param {Array<SamplingRuleLike>|SamplingRuleLike} rules - Rules to normalize.
   * @param {number|undefined} sampleRate
   * @param {number} rateLimit
   * @param {string|undefined} provenance
   * @returns {Array<import('./sampling_rule')>}
   */
  #normalizeRules (rules, sampleRate, rateLimit, provenance) {
    rules = Array.isArray(rules) ? rules.flat() : [rules]

    rules.push({ sampleRate, maxPerSecond: rateLimit, provenance })

    const result = []
    for (const rule of rules) {
      const sampleRate = Number.parseFloat(String(rule.sampleRate))
      // TODO(BridgeAR): Debug logging invalid rules fails our tests.
      // Should we definitely not know about these?
      if (!Number.isNaN(sampleRate)) {
        result.push(SamplingRule.from({ ...rule, sampleRate }))
      }
    }
    return result
  }

  /**
   * Finds the first matching rule for the given span.
   *
   * @param {DatadogSpan} span
   * @param {string} [pendingResource]
   * @returns {import('./sampling_rule')|undefined}
   */
  #findRule (span, pendingResource) {
    // TODO: Change underscored properties to private ones.
    for (const rule of this._rules) {
      if (rule.match(span, pendingResource)) return rule
    }
  }

  /**
   * Convenience helper to keep a trace with an optional product mechanism.
   *
   * @param {DatadogSpan} span
   * @param {Product} [product]
   */
  static keepTrace (span, product) {
    span?._prioritySampler?.setPriority(span, USER_KEEP, product)
  }
}

module.exports = PrioritySampler
