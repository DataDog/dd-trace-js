'use strict'

const v5 = require('./config-v5-overrides.json')

/**
 * @param {import('../../packages/dd-trace/src/config/helper').SupportedConfigurationsJson} source
 * @param {number} major
 */
function applyMajorOverrides (source, major) {
  const { supportedConfigurations } = source
  if (major < 6) {
    for (const [name, fields] of Object.entries(v5)) {
      supportedConfigurations[name] = [{ ...supportedConfigurations[name]?.[0], ...fields }]
    }
  }
  if (major < 7 && supportedConfigurations.DD_TRACE_ELECTRON_ENABLED?.[0]) {
    supportedConfigurations.DD_TRACE_ELECTRON_ENABLED[0].default = 'true'
  }
}

module.exports = applyMajorOverrides
