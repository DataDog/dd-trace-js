'use strict'

const log = require('../log')
const { incomingHttpRequestStart } = require('./channels')
const integrations = require('./integrations')
const AIGuard = require('./sdk')

let isEnabled = false
let aiguard

function onIncomingHttpRequestStart () {
  // No-op: subscribing ensures the HTTP plugin spreads req onto the store
}

function enable (tracer, config) {
  if (isEnabled) return

  try {
    aiguard = new AIGuard(tracer, config)
    const block = config.aiguard.DD_AI_GUARD_BLOCK !== false
    const analyzeStreamResponses = config.aiguard.DD_AI_GUARD_ANALYZE_STREAM_RESPONSES_ENABLED
    const mcpEnabled = config.aiguard.DD_AI_GUARD_MCP_ENABLED !== false
    const disabledIntegrations = config.aiguard.DD_AI_GUARD_DISABLED_INTEGRATIONS

    incomingHttpRequestStart.subscribe(onIncomingHttpRequestStart)
    integrations.enable(aiguard, block, analyzeStreamResponses, disabledIntegrations, mcpEnabled)

    isEnabled = true
  } catch (err) {
    log.error('AIGuard: unexpected error during initialization: %s', err.message)
    reset()
  }
}

function disable () {
  if (!isEnabled) return

  reset()
}

function reset () {
  incomingHttpRequestStart.unsubscribe(onIncomingHttpRequestStart)
  integrations.disable()

  aiguard = undefined
  isEnabled = false
}

module.exports = { enable, disable }
