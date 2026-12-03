'use strict'

const applyMajorOverrides = require('./major-overrides')

/**
 * @typedef {import('./helper').SupportedConfigurationsJson} SupportedConfigurationsJson
 * @typedef {import('./helper').SupportedConfigurationEntry} SupportedConfigurationEntry
 * @typedef {Omit<SupportedConfigurationEntry, 'allowed'> & {
 *   aliasOnly?: boolean,
 *   codeTransform?: string,
 *   allowed?: { pattern: string, validateDefault: boolean, syntax: 'ecma_script' },
 * }} PreparedDefinition
 * @typedef {{
 *   name: string,
 *   input: string,
 *   output: 'host',
 *   slot: number,
 *   fallback?: boolean,
 * }} HostTransform
 */

/**
 * @param {SupportedConfigurationsJson} source A freshly loaded manifest.
 * @param {number} major
 */
function prepareManifest (source, major) {
  const { supportedConfigurations } = source
  applyMajorOverrides(supportedConfigurations, major)

  /** @type {Map<string, HostTransform>} */
  const hostTransforms = new Map()
  const prepared = {}
  for (const [name, entries] of Object.entries(supportedConfigurations)) {
    prepared[name] = entries.map(entry => {
      const { transform: originalTransform, allowed, ...definition } = entry
      const transform = originalTransform === 'iastRequestSampling' ? undefined : originalTransform
      if (transform) {
        const bindingName = `${transform}:${entry.type}`
        if (!hostTransforms.has(bindingName)) {
          hostTransforms.set(bindingName, {
            name: transform, input: entry.type, output: 'host', slot: hostTransforms.size, fallback: true,
          })
        }
      }

      /** @type {PreparedDefinition} */
      const rule = definition
      if (entry.deprecated && entry.aliases) {
        rule.aliasOnly = true
      }
      if (allowed !== undefined) {
        rule.allowed = { pattern: allowed, validateDefault: originalTransform !== undefined, syntax: 'ecma_script' }
      }
      if (transform) {
        rule.transform = transform
      }
      if (entry.configurationNames && !rule.aliasOnly) {
        rule.codeTransform = 'node.programmatic'
      }
      return rule
    })
  }

  hostTransforms.set('node.programmatic:host', {
    name: 'node.programmatic', input: 'host', output: 'host', slot: hostTransforms.size,
  })
  const programmaticConfigurations = {}
  if (source.programmaticConfigurations) {
    for (const [name, definitions] of Object.entries(source.programmaticConfigurations)) {
      programmaticConfigurations[name] = definitions.map(definition => {
        return { ...definition, codeTransform: 'node.programmatic' }
      })
    }
  }

  return {
    manifest: { ...source, supportedConfigurations: prepared, programmaticConfigurations },
    hostTransforms: [...hostTransforms.values()],
  }
}

module.exports = prepareManifest
