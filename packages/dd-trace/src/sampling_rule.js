'use strict'

const { globMatch } = require('../src/util')
const { getSpanResource } = require('./http-resource')
const RateLimiter = require('./rate_limiter')
const Sampler = require('./sampler')

/**
 * Typedefs for clarity when matching spans.
 *
 * @typedef {import('./opentracing/span')} DatadogSpan
 * @typedef {import('./opentracing/span_context')} DatadogSpanContext
 *
 * @callback Locator
 * A function that derives a string subject from a span.
 * @param {DatadogSpan} span
 * @param {string} [pendingResource]
 * @returns {string|undefined}
 *
 * @typedef {object} RuleMatcher
 * @property {(span: DatadogSpan, pendingResource?: string) => boolean} match - Returns true if the span matches.
 */

/**
 * Matcher that always returns true.
 * Implements the minimal `RuleMatcher` interface.
 * @implements {RuleMatcher}
 */
class AlwaysMatcher {
  /**
   * @param {DatadogSpan} span
   */
  match (span) {
    return true
  }
}

/**
 * Matcher that always returns false for unsupported patterns.
 * Implements the minimal `RuleMatcher` interface.
 * @implements {RuleMatcher}
 */
class NeverMatcher {
  /**
   * @param {DatadogSpan} span
   */
  match (span) {
    return false
  }
}

/**
 * Matcher that evaluates a glob pattern against a derived subject.
 */
class GlobMatcher {
  /**
   * @param {string} pattern - Glob pattern used to match the subject.
   * @param {Locator} locator - Function extracting the subject to match.
   */
  constructor (pattern, locator) {
    this.pattern = pattern
    this.locator = locator
  }

  /**
   * @param {DatadogSpan} span
   * @param {string} [pendingResource]
   */
  match (span, pendingResource) {
    const subject = this.locator(span, pendingResource)
    if (!subject) return false
    return globMatch(this.pattern, subject)
  }
}

/**
 * Matcher that evaluates a regular expression against a derived subject.
 */
class RegExpMatcher {
  #resetLastIndex

  /**
   * @param {RegExp} pattern - Regular expression used to test the subject.
   * @param {Locator} locator - Function extracting the subject to test.
   */
  constructor (pattern, locator) {
    this.pattern = pattern
    this.locator = locator
    this.#resetLastIndex = pattern.global || pattern.sticky
  }

  /**
   * @param {DatadogSpan} span
   * @param {string} [pendingResource]
   */
  match (span, pendingResource) {
    const subject = this.locator(span, pendingResource)
    if (subject === undefined) return false
    if (!this.#resetLastIndex) return this.pattern.test(subject)

    this.pattern.lastIndex = 0
    const matched = this.pattern.test(subject)
    this.pattern.lastIndex = 0
    return matched
  }
}

/**
 * Creates a matcher for the provided pattern and locator.
 * Returns a glob matcher for non-trivial strings, a regexp matcher for RegExp,
 * an always-true matcher for wildcard patterns, or an always-false matcher for
 * unsupported patterns.
 *
 * @param {unknown} pattern
 * @param {Locator} locator
 * @returns {RuleMatcher}
 */
function matcher (pattern, locator) {
  if (pattern instanceof RegExp) {
    return new RegExpMatcher(pattern, locator)
  }

  if (typeof pattern === 'string') {
    if (pattern === '*' || pattern === '**' || pattern === '***') {
      return new AlwaysMatcher()
    }
    return new GlobMatcher(pattern, locator)
  }
  return new NeverMatcher()
}

/**
 * Creates a locator that reads a specific tag from the span context.
 *
 * @param {string} tag
 * @returns {Locator}
 */
function makeTagLocator (tag) {
  return (span) => span.context().getTag(tag)
}

/**
 * Extracts the operation name from the span context.
 *
 * @param {DatadogSpan} span
 * @returns {string|undefined}
 */
function nameLocator (span) {
  return span.context()._name
}

/**
 * Extracts the service name from the span context or tracer configuration.
 *
 * @param {DatadogSpan} span
 * @returns {string|undefined}
 */
function serviceLocator (span) {
  const context = span.context()
  return context.getTag('service') ||
    context.getTag('service.name') ||
    span.tracer()._service
}

/**
 * Extracts the resource name from the span context.
 *
 * @param {DatadogSpan} span
 * @param {string} [pendingResource]
 * @returns {string|undefined}
 */
function resourceLocator (span, pendingResource) {
  const resource = getSpanResource(span.context())
  return resource === undefined ? pendingResource : resource
}

/**
 * Configuration options for a sampling rule.
 *
 * @typedef {object} SamplingRuleConfig
 * @property {string|RegExp} [name] - Match on span operation name.
 * @property {string|RegExp} [service] - Match on service name.
 * @property {string|RegExp} [resource] - Match on resource name.
 * @property {Record<string, string|RegExp>} [tags] - Match on specific tag values by key.
 * @property {number} [sampleRate=1] - Deterministic sampling rate in [0, 1].
 * @property {string} [provenance] - Optional provenance/metadata for this rule.
 * @property {number} [maxPerSecond] - Maximum samples per second (rate limit).
 * @property {boolean} [discard=false] - Whether to fully drop a trace if not kept.
 */

/**
 * SamplingRule encapsulates matching criteria and sampling/limiting behavior
 * to decide whether a span should be sampled.
 */
class SamplingRule {
  #requiresResource = false

  /**
   * @param {SamplingRuleConfig} [config]
   */
  constructor ({ name, service, resource, tags, sampleRate = 1, provenance, maxPerSecond, discard = false } = {}) {
    this.matchers = []

    if (name !== undefined) {
      this.matchers.push(matcher(name, nameLocator))
    }
    if (service !== undefined) {
      this.matchers.push(matcher(service, serviceLocator))
    }
    if (resource !== undefined) {
      const resourceMatcher = matcher(resource, resourceLocator)
      this.#requiresResource = resourceMatcher instanceof GlobMatcher || resourceMatcher instanceof RegExpMatcher
      this.matchers.push(resourceMatcher)
    }
    if (tags) {
      for (const [key, value] of Object.entries(tags)) {
        this.matchers.push(matcher(value, makeTagLocator(key)))
      }
    }

    this._sampler = new Sampler(sampleRate)
    this._limiter = undefined
    this.provenance = provenance
    this.discard = !!discard

    if (Number.isFinite(maxPerSecond)) {
      this._limiter = new RateLimiter(maxPerSecond)
    }
  }

  /**
   * Constructs a SamplingRule from the given configuration.
   * @param {SamplingRuleConfig} config
   * @returns {SamplingRule}
   */
  static from (config) {
    return new SamplingRule(config)
  }

  /**
   * Deterministic sampling rate in [0, 1].
   */
  get sampleRate () {
    return this._sampler.rate()
  }

  canKeepFromPendingResource () {
    return this.#requiresResource && !this.discard && this.sampleRate === 1
  }

  /**
   * Effective rate applied by the rate limiter, if configured.
   * @returns {number|undefined}
   */
  get effectiveRate () {
    return this._limiter && this._limiter.effectiveRate()
  }

  /**
   * Maximum samples per second if a limiter is present.
   * @returns {number|undefined}
   */
  get maxPerSecond () {
    return this._limiter && this._limiter._rateLimit
  }

  /**
   * Checks whether the provided span matches all configured criteria.
   *
   * @param {DatadogSpan} span
   * @param {string} [pendingResource]
   */
  match (span, pendingResource) {
    for (const matcher of this.matchers) {
      if (!matcher.match(span, pendingResource)) {
        return false
      }
    }

    return true
  }

  /**
   * Determines whether a span should be sampled based on the configured sampling rule.
   *
   * @param {DatadogSpan|DatadogSpanContext} span - The span or span context to evaluate.
   * @param {boolean} [distinguishRateLimit] Return `undefined` instead of `false` for a rate-limit rejection.
   */
  sample (span, distinguishRateLimit = false) {
    if (!this._sampler.isSampled(span)) return false

    if (this._limiter && !this._limiter.isAllowed()) return distinguishRateLimit ? undefined : false
    return true
  }
}

module.exports = SamplingRule
