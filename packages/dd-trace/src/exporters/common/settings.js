'use strict'

/**
 * Connection settings shared by the exporter agents and requests.
 *
 * The tracer applies its configuration once in `init()`. Until then, and in worker threads that have no tracer
 * configuration, the defaults below apply. They match the defaults in `supported-configurations.json`. Reading the
 * configuration from here, rather than through `getConfig()`, keeps the transport from building a configuration
 * of its own, which would reconfigure logging as a side effect.
 */
const settings = {
  connectTimeoutMs: 0,
  timeoutMs: 2000,
  maxBufferBytes: 64 * 1024 * 1024,
}

/**
 * @param {{ exporter: import('../../config/config-types').ConfigProperties['exporter'] }} config
 */
function configure ({ exporter }) {
  settings.connectTimeoutMs = exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS
  settings.timeoutMs = exporter.DD_TRACE_AGENT_TIMEOUT_MS
  settings.maxBufferBytes = exporter.DD_TRACE_AGENT_MAX_BUFFER_BYTES
}

module.exports = { configure, settings }
