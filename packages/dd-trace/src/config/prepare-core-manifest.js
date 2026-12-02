'use strict'

const applyMajorOverrides = require('./major-overrides')

const nativeTransforms = new Set(['sampleRate', 'toLowerCase', 'toUpperCase'])
const portableCodeTypes = new Set(['boolean', 'decimal', 'int', 'string'])
const bootstrapTypes = { DD_TRACE_DEBUG: 'boolean', DD_TRACE_LOG_LEVEL: 'string' }

/**
 * @typedef {import('./helper').SupportedConfigurationsJson} SupportedConfigurationsJson
 * @typedef {import('./helper').SupportedConfigurationEntry} SupportedConfigurationEntry
 * @typedef {{
 *   preserveEmptyItems?: boolean,
 *   mapSyntax?: 'equals_percent_decoded' | 'colon_or_space_separated',
 * }} ParseOptions
 * @typedef {Omit<SupportedConfigurationEntry, 'allowed'> & {
 *   aliasOnly?: boolean,
 *   codeTransform?: string,
 *   allowed?: { pattern: string, validateDefault: boolean },
 *   parse?: ParseOptions,
 * }} PreparedDefinition
 * @typedef {{
 *   name: string,
 *   input: string,
 *   output: 'host',
 *   slot: number,
 * }} HostTransform
 * @typedef {{ definitions: PreparedDefinition[], asciiOnly: boolean }} CodeRule
 */

/**
 * @param {string} pattern
 */
function portablePattern (pattern) {
  if (pattern === '.+') {
    return String.raw`[^\r\n\x{2028}\x{2029}]+`
  }
  if (/[^\x20-\x7E]|\\[^d.]|\[\^|\(\?(?!:)|(?<!\\)\./.test(pattern)) {
    return
  }

  // Legacy ECMAScript case folding and \d are ASCII for these patterns.
  return `(?i-u:${pattern})`
}

/**
 * @param {SupportedConfigurationsJson} source A freshly loaded manifest.
 * @param {number} major
 */
function prepareManifest (source, major) {
  const { supportedConfigurations } = source
  applyMajorOverrides(supportedConfigurations, major)

  /** @type {Map<string, HostTransform>} */
  const hostTransforms = new Map()
  /** @type {Record<string, CodeRule>} */
  const codeRules = Object.create(null)
  /** @type {Record<string, PreparedDefinition[]>} */
  const bootstrapDefinitions = Object.create(null)
  const prepared = {}
  for (const [name, entries] of Object.entries(supportedConfigurations)) {
    prepared[name] = entries.map(entry => {
      const { transform: originalTransform, allowed, ...definition } = entry
      let transform = originalTransform === 'iastRequestSampling' ? undefined : originalTransform
      const pattern = allowed && portablePattern(allowed)
      const hostAllowed = allowed && pattern === undefined
      const validateDefault = originalTransform !== undefined
      const useHost = hostAllowed || transform && !nativeTransforms.has(transform)
      if (useHost) {
        const hostName = hostAllowed
          ? `node.allowed.${name}`
          : `node.${transform}`
        const bindingName = `${hostName}:${entry.type}`
        if (!hostTransforms.has(bindingName)) {
          hostTransforms.set(bindingName, {
            name: hostName, input: entry.type, output: 'host', slot: hostTransforms.size,
          })
        }
        transform = hostName
      }

      /** @type {PreparedDefinition} */
      const rule = definition
      if (entry.deprecated && entry.aliases) {
        rule.aliasOnly = true
      }
      if (pattern) {
        rule.allowed = { pattern, validateDefault }
      }
      if (transform) {
        rule.transform = transform
      }
      if (name === 'DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS') {
        rule.parse = { preserveEmptyItems: true }
      } else if (entry.type === 'map' && name.startsWith('OTEL_')) {
        rule.parse = { mapSyntax: 'equals_percent_decoded' }
      } else if (name === 'DD_TAGS') {
        rule.parse = { mapSyntax: 'colon_or_space_separated' }
      }
      if (rule.type === bootstrapTypes[name] && entries.length === 1 &&
        !rule.aliasOnly && !entry.sensitive && !hostAllowed && originalTransform === undefined) {
        bootstrapDefinitions[name] = [{
          implementation: entry.implementation,
          type: rule.type,
          default: null,
          allowed: rule.allowed,
        }]
      }
      if (!useHost && !rule.aliasOnly && !entry.sensitive && entry.configurationNames &&
        portableCodeTypes.has(rule.type)) {
        codeRules[name] = {
          definitions: [rule],
          asciiOnly: transform === 'toLowerCase' || transform === 'toUpperCase',
        }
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
      programmaticConfigurations[name] = definitions.map(definition => ({
        ...definition, codeTransform: 'node.programmatic',
      }))
    }
  }

  return {
    manifest: { ...source, supportedConfigurations: prepared, programmaticConfigurations },
    hostTransforms: [...hostTransforms.values()],
    codeRules,
    bootstrap: {
      manifest: JSON.stringify({ version: '2', supportedConfigurations: bootstrapDefinitions }),
      names: Object.keys(bootstrapDefinitions),
    },
  }
}

module.exports = prepareManifest
