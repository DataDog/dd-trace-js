'use strict'

const { createSiteUrl } = require('../exporters/common/url')
const getGitMetadata = require('../git_metadata')

/**
 * @param {ReturnType<import('../config')>} config
 * @param {string} [inputPath]
 */
module.exports = function getDebuggerConfig (config, inputPath) {
  const { commitSHA, repositoryUrl } = getGitMetadata(config)
  const agentless = config.DD_AGENTLESS_ENABLED
  const agentlessUrl = agentless ? createSiteUrl(config.agent.DD_SITE, 'debugger-intake') : undefined
  if (agentless && agentlessUrl === undefined) return

  return {
    agentless,
    apiKey: agentless ? config.DD_API_KEY : undefined,
    commitSHA,
    debug: config.debug,
    dynamicInstrumentation: config.dynamicInstrumentation,
    env: config.resource.DD_ENV,
    exporter: config.exporter,
    hostname: config.agent.DD_AGENT_HOST,
    logLevel: config.logging.DD_TRACE_LOG_LEVEL,
    port: config.agent.DD_TRACE_AGENT_PORT,
    propagateProcessTags: { enabled: config.DD_EXPERIMENTAL_PROPAGATE_PROCESS_TAGS_ENABLED },
    repositoryUrl,
    runtimeId: config.resource.DD_TAGS['runtime-id'],
    service: config.resource.DD_SERVICE,
    url: agentlessUrl === undefined ? config.agent.DD_TRACE_AGENT_URL.toString() : agentlessUrl.origin,
    version: config.resource.DD_VERSION,
    inputPath,
  }
}
