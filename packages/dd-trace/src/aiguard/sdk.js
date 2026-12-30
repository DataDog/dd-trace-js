'use strict'

const AIGuardClient = require('./client')
const { createEvaluationOutcome, EvaluationReporter } = require('./evaluation')
const { AIGuardAbortError } = require('./errors')
const NoopAIGuard = require('./noop')
const TAGS = require('./tags')

class AIGuard extends NoopAIGuard {
  #tracer
  #client
  #reporter
  #redactionEnabled
  #meta

  /**
   * @param {import('../tracer')} tracer - Tracer instance
   * @param {import('../config/config-base')} config - Tracer configuration
   */
  constructor (tracer, config) {
    super()

    this.#tracer = tracer
    this.#client = new AIGuardClient(config)
    this.#reporter = new EvaluationReporter(config)
    this.#redactionEnabled = config.aiguard.DD_AI_GUARD_REDACTION_ENABLED
    this.#meta = { service: config.resource.DD_SERVICE, env: config.resource.DD_ENV }
  }

  evaluate (messages, opts) {
    const {
      block = true,
      source = TAGS.SOURCE_SDK,
      integration = TAGS.INTEGRATION_NONE,
      childOf,
      tags: customTags,
      mcpServers: requestedMcpServers,
    } = opts ?? {}
    // Only pass `childOf` when truthy so `tracer.trace`'s default (`scope().active()`)
    // still applies for SDK callers that don't supply an explicit parent.
    const traceOpts = childOf ? { childOf } : {}
    // Only a non-empty list is sent; its entries are sent as given, like the messages.
    const mcpServers = Array.isArray(requestedMcpServers) && requestedMcpServers.length > 0
      ? requestedMcpServers
      : undefined
    return this.#tracer.trace(TAGS.RESOURCE, traceOpts, async (span) => {
      const options = { source, integration, tags: customTags, mcpServers }
      let report
      let evaluation
      try {
        report = this.#reporter.start(span, messages, options)
        evaluation = await this.#client.evaluate(report.messages, this.#meta, mcpServers)
      } catch (error) {
        this.#reporter.fail(report, error?.telemetryType ?? TAGS.ERROR_TYPE_CLIENT, options)
        throw error
      }

      const outcome = createEvaluationOutcome(report.messages, evaluation, {
        block,
        redactionEnabled: this.#redactionEnabled,
      })
      this.#reporter.finish(report, outcome)

      if (outcome.shouldBlock) {
        const { reason, tags, tagProbabilities, sds } = outcome.result
        throw new AIGuardAbortError(reason, tags, tagProbabilities, sds)
      }

      return outcome.result
    })
  }
}

module.exports = AIGuard
