'use strict'

const { channel } = require('dc-polyfill')

const logger = require('../../log')
const { isFrozenError } = require('../../microvm-lifecycle')
const { EVP_PROXY_AGENT_BASE_PATH } = require('../constants/writers')
const telemetry = require('../telemetry')
const { fetchAgentInfo } = require('../../agent/info')

const thawChannel = channel('datadog:microvm:thaw')

/**
 * @param {import('../../config/config-base')} config
 * @param {(agentless: boolean, agentAvailable?: boolean) => void} setWritersAgentlessValue
 */
function setAgentStrategy (config, setWritersAgentlessValue) {
  const agentlessEnabled = config.llmobs.DD_LLMOBS_AGENTLESS_ENABLED

  if (agentlessEnabled != null) {
    setWritersAgentlessValue(agentlessEnabled)
    return
  }

  const discover = () => fetchAgentInfo(config.url, (err, agentInfo) => {
    // A discovery refused by the snapshot freeze says nothing about the agent, and a route chosen
    // from it would be copied into every clone. Ask again after the thaw.
    if (isFrozenError(err)) {
      thawChannel.subscribe(onThaw)
      return
    }

    if (err) {
      setWritersAgentlessValue(true, false)
      return
    }

    const endpoints = agentInfo.endpoints
    // The Lambda extension lists full proxy paths (e.g. /evp_proxy/v2/api/v2/llmobs), not the bare prefix.
    const hasEndpoint = Array.isArray(endpoints) &&
      endpoints.some(endpoint => typeof endpoint === 'string' && endpoint.startsWith(EVP_PROXY_AGENT_BASE_PATH))
    setWritersAgentlessValue(!hasEndpoint)
  }, { keepProcessAlive: true })

  function onThaw () {
    thawChannel.unsubscribe(onThaw)
    discover()
  }

  discover()
}

function parseResponseAndLog (err, code, eventsLength, url, eventType) {
  if (isFrozenError(err)) return
  if (code === 403 && err.message.includes('API key is invalid')) {
    logger.error(
      '[LLMObs] The provided Datadog API key is invalid (likely due to an API key and DD_SITE mismatch). ' +
      'Please verify your API key and DD_SITE are correct.'
    )
    telemetry.recordDroppedPayload(eventsLength, eventType, 'request_error')
  } else if (err) {
    logger.error(
      'Error sending %d LLMObs %s events to %s: %s', eventsLength, eventType, url, err.message, err
    )
    telemetry.recordDroppedPayload(eventsLength, eventType, 'request_error')
  } else if (code >= 300) {
    logger.error(
      'Error sending %d LLMObs %s events to %s: %s', eventsLength, eventType, url, code
    )
    telemetry.recordDroppedPayload(eventsLength, eventType, 'http_error')
  } else {
    logger.debug(`Sent ${eventsLength} LLMObs ${eventType} events to ${url}`)
  }
}

module.exports = {
  setAgentStrategy,
  parseResponseAndLog,
}
