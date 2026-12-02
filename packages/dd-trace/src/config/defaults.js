'use strict'

const assert = require('node:assert')
const util = require('util')

const { DD_MAJOR } = require('../../../../version')
const {
  parsers,
  programmaticTypeCoercions,
  transformers,
  telemetryTransformers,
  setWarnInvalidValue,
} = require('./parsers')
const applyMajorOverrides = require('./major-overrides')
const { decodeValue, getCoreArtifacts } = require('./startup')
const {
  programmaticConfigurations,
  supportedConfigurations,
} = /** @type {import('./helper').SupportedConfigurationsJson} */ (require('./supported-configurations.json'))

applyMajorOverrides(supportedConfigurations, DD_MAJOR)
const preparedDefaults = getCoreArtifacts(DD_MAJOR).config?.defaults

let log
let seqId = 0
const configWithOrigin = new Map()
const parseErrors = new Map()

/**
 * Warns about an invalid value for an option and adds the error to the last telemetry entry if it is not already set.
 * Logging happens only if the error is not already set or the option name is different from the last telemetry entry.
 *
 * @param {unknown} value - The value that is invalid.
 * @param {string} optionName - The name of the option.
 * @param {string} source - The source of the value.
 * @param {string} baseMessage - The base message to use for the warning.
 * @param {Error} [error] - An error that was thrown while parsing the value.
 * @param {string} [outcome] - The outcome after the invalid value is rejected.
 */
function warnInvalidValue (value, optionName, source, baseMessage, error, outcome = 'picked default') {
  const canonicalName = optionsTable[optionName]?.canonicalName ?? optionName
  const displayValue = sensitiveConfigurations.has(canonicalName) ? '<redacted>' : value
  const telemetryKey = canonicalName + source
  const telemetryEntry = configWithOrigin.get(telemetryKey)
  // Lazy load log module to avoid circular dependency
  if (!parseErrors.has(telemetryKey) && !telemetryEntry?.error) {
    // TODO: Report the prior source when an invalid value does not use the default.
    let message = `${baseMessage}: ${util.inspect(displayValue)} for ${optionName} (source: ${source})`
    if (outcome) message += `, ${outcome}`
    if (error) {
      error.stack = error.toString()
      message += `\n\n${util.inspect(error)}`
    }
    const telemetryError = { code: null, message }
    if (telemetryEntry) {
      telemetryEntry.error = telemetryError
    } else {
      parseErrors.set(telemetryKey, telemetryError)
    }
    log ??= require('../log')
    const logLevel = error ? 'error' : 'warn'
    log[logLevel](message)
  }
}
setWarnInvalidValue(warnInvalidValue)

/** @type {import('./config-types').ConfigDefaults} */
const defaults = {
  instrumentationSource: 'manual',
  isServiceUserProvided: false,
  plugins: programmaticConfigurations?.plugins?.[0].default !== 'false',
  isCiVisibility: programmaticConfigurations?.isCiVisibility?.[0].default === 'true',
  logger: undefined,
}

for (const [name, value = null] of Object.entries(defaults)) {
  configWithOrigin.set(`${name}default`, {
    name,
    value,
    origin: 'default',
    seq_id: seqId++,
  })
}

/**
 * @param {unknown} value
 * @param {string} origin
 * @param {string} optionName
 * @param {string} [configId]
 * @param {import('./startup').ConfigurationRecord} [record]
 */
function generateTelemetry (value = null, origin, optionName, configId, record) {
  const tableEntry = configurationsTable[optionName]
  const { type, canonicalName = record?.name ?? optionName } = tableEntry ?? { type: typeof value }
  const error = parseErrors.get(`${canonicalName}${origin}`)
  // Sensitive configurations are excluded from configuration telemetry: their
  // entry is never added to `configWithOrigin`, the single source for every
  // telemetry path (app-started and app-client-configuration-change).
  if (sensitiveConfigurations.has(canonicalName)) {
    return
  }
  // TODO: Should we not send defaults to telemetry to reduce size?
  // TODO: How to handle aliases/actual names in the future? Optional fields? Normalize the name at intake?
  // TODO: Validate that space separated tags are parsed by the backend. Optimizations would be possible with that.
  // TODO: How to handle telemetry reporting for aliases?
  if (record?.value !== undefined) {
    value = decodeValue(record.value)
  } else if (value !== null) {
    if (error && typeof value === 'object') {
      value = util.inspect(value, { customInspect: false, getters: false })
    } else if (telemetryTransformers[type]) {
      value = telemetryTransformers[type](value)
    } else if (typeof value === 'object' && value !== null) {
      // Custom optionsTable entries (no `configurationsTable` row, e.g. `logger`)
      // hold opaque user-supplied references that may carry cycles, so avoid
      // traversing them via JSON.stringify.
      value = tableEntry === undefined
        ? util.inspect(value, { depth: -1 })
        : value instanceof URL ? String(value) : JSON.stringify(value)
    } else if (typeof value === 'function') {
      value = value.name || 'function'
    }
  }
  const telemetryEntry = {
    name: canonicalName,
    value,
    origin,
    seq_id: seqId++,
  }
  if (configId !== undefined) {
    telemetryEntry.config_id = configId
  }
  if (error) {
    parseErrors.delete(`${canonicalName}${origin}`)
    telemetryEntry.error = error
  }
  configWithOrigin.set(`${canonicalName}${origin}`, telemetryEntry)
}

// Iterate over the object and always handle the leaf properties as lookup.
// Example entries:
//
// cloudPayloadTagging: {
//   nestedProperties: [
//     'rules',
//     'requestsEnabled',
//     'responses',
//   ],
//   option: {
//     property: 'rules',
//     parser: parsers.JSON,
//     canonicalName: 'DD_TRACE_CLOUD_REQUEST_PAYLOAD_TAGGING',
//     transformer: transformers.toCamelCase,
//   },
// },
// 'cloudPayloadTagging.responses': {
//   nestedProperties: [
//     'enabled',
//   ],
// },
// 'cloudPayloadTagging.rules': {},
// 'cloudPayloadTagging.requestsEnabled': {},
// 'cloudPayloadTagging.responses.enabled': {}
const optionsTable = {
  // Additional properties that are not supported by the supported-configurations.json file.
  lookup: {
    property: 'lookup',
    type: 'FUNCTION',
  },
  logger: {
    transformer (object) {
      // Create lazily to avoid the overhead when not used.
      // Match at least one log level.
      const knownLogLevels = new Set(supportedConfigurations.DD_TRACE_LOG_LEVEL[0].allowed?.split('|'))
      if (typeof object !== 'object' || object === null) {
        return object
      }
      let matched = false
      for (const logLevel of knownLogLevels) {
        if (object[logLevel] !== undefined) {
          if (typeof object[logLevel] !== 'function') {
            warnInvalidValue(object[logLevel], 'logger', 'default', `Invalid log level ${logLevel}`)
            return
          }
          matched = true
        }
      }
      if (matched) {
        return object
      }
    },
    property: 'logger',
    type: 'MAP',
  },
  isCiVisibility: {
    property: 'isCiVisibility',
    type: 'BOOLEAN',
  },
  plugins: {
    property: 'plugins',
    type: 'BOOLEAN',
  },
}

const parser = (value, optionName, source, reportInvalid = true) => {
  const { type, canonicalName = optionName } = configurationsTable[optionName]
  const parsed = parsers[type](value, canonicalName)
  if (parsed === undefined && reportInvalid) {
    warnInvalidValue(value, optionName, source, `Invalid ${type} input`)
  }
  return parsed
}

/**
 * @template {import('./config-types').ConfigPath} TPath
 * @type {Partial<Record<TPath, import('./config-types').ConfigurationOption>>} ConfigurationsTable
 */
const configurationsTable = {}

// One way aliases. Must be applied in apply calculated entries.
const fallbackConfigurations = new Map()

const regExps = {}

// Canonical names of configurations whose value is excluded from configuration
// telemetry. Driven by the `sensitive: true` attribute in
// `supported-configurations.json` so new entries opt in without code changes.
const sensitiveConfigurations = new Set()

for (const [canonicalName, entries] of Object.entries(supportedConfigurations)) {
  if (entries.length !== 1) {
    // TODO: Determine if we really want to support multiple entries for a canonical name.
    // This would be needed to show official support for multiple diverging implementations
    // at a time with by checking for another configuration that is not the canonical name.
    throw new Error(
      `Multiple entries found for canonical name: ${canonicalName}. ` +
      'This is currently not supported and must be implemented, if needed.'
    )
  }
  for (const entry of entries) {
    // A deprecated entry that only aliases a canonical option must not surface as
    // its own Config property/default: the canonical entry already owns the value
    // and the alias is resolved by helper.js. helper.js drops these from the shared
    // supported-configurations object (after registering the deprecation), but that
    // mutation is order-dependent on which module loads first. Skip here too so
    // `defaults` is identical regardless of load order (it differed in v5, where
    // major-overrides keeps these entries instead of deleting them outright).
    if (entry.deprecated && entry.aliases) continue
    if (entry.sensitive) {
      sensitiveConfigurations.add(canonicalName)
    }
    const fullPropertyName = entry.namespace
      ? `${entry.namespace}.${canonicalName}`
      : (entry.internalPropertyName ?? entry.configurationNames?.[0] ?? canonicalName)
    const type = entry.type.toUpperCase()
    assert.ok(programmaticTypeCoercions[type])

    let transformer = transformers[entry.transform]
    if (entry.allowed) {
      regExps[entry.allowed] ??= new RegExp(`^(${entry.allowed})$`, 'i')
      const allowed = regExps[entry.allowed]
      const originalTransform = transformer
      transformer = (value, optionName, source, reportInvalid = true) => {
        if (!allowed.test(value)) {
          if (reportInvalid) warnInvalidValue(value, optionName, source, 'Invalid value')
          return
        }
        if (originalTransform) {
          value = originalTransform(value, optionName, source, reportInvalid)
        }
        return value
      }
    }

    const option = { parser, type }

    if (fullPropertyName !== canonicalName) {
      option.property = fullPropertyName
      option.canonicalName = canonicalName
      configurationsTable[fullPropertyName] = option
    }
    if (transformer) {
      option.transformer = transformer
    }
    if (entry.configurationNames) {
      addOption(option, entry.configurationNames)
    }
    configurationsTable[canonicalName] = option

    if (preparedDefaults && Object.hasOwn(preparedDefaults, canonicalName)) {
      const prepared = preparedDefaults[canonicalName]
      const value = decodeValue(prepared)
      defaults[fullPropertyName] = prepared?.kind === 'map'
        ? { .../** @type {Record<string, string>} */ (value) }
        : value
    } else if (entry.default === null) {
      defaults[fullPropertyName] = undefined
    } else {
      let parsedDefault = parser(entry.default, fullPropertyName, 'default')
      if (entry.transform) {
        parsedDefault = transformer(parsedDefault, fullPropertyName, 'default')
      }
      defaults[fullPropertyName] = parsedDefault
    }
    generateTelemetry(defaults[fullPropertyName], 'default', fullPropertyName)

    if (entry.aliases) {
      for (const alias of entry.aliases) {
        if (!supportedConfigurations[alias]) {
          // An actual alias has no matching entry
          continue
        }
        if (!supportedConfigurations[alias].aliases?.includes(canonicalName)) {
          // Alias will be replaced with the full property name of the alias, if it exists.
          fallbackConfigurations.set(fullPropertyName, alias)
        }
      }
    }
  }
}

// Programmatic only. The Feature Flagging provider validates the raw value, and it is redacted because
// a wrong-shaped selection would otherwise be printed or sent as is in configuration telemetry.
addOption({ property: 'featureFlags.flagSelection', type: 'PASSTHROUGH' }, ['featureFlags.flagSelection'])
sensitiveConfigurations.add('featureFlags.flagSelection')

// Replace the alias with the canonical property name.
for (const [fullPropertyName, alias] of fallbackConfigurations) {
  if (configurationsTable[alias]?.property) {
    fallbackConfigurations.set(fullPropertyName, configurationsTable[alias].property)
  }
}

function addOption (option, configurationNames) {
  for (const name of configurationNames) {
    let index = -1
    let lastNestedProperties
    while (true) {
      const nextIndex = name.indexOf('.', index + 1)
      const intermediateName = nextIndex === -1 ? name : name.slice(0, nextIndex)
      if (lastNestedProperties) {
        lastNestedProperties.add(intermediateName.slice(index + 1))
      }

      if (nextIndex === -1) {
        if (optionsTable[name]) {
          if (optionsTable[name].nestedProperties && !optionsTable[name].option) {
            optionsTable[name].option = option
            break
          }
          throw new Error(`Duplicate configuration name: ${name}`)
        }
        optionsTable[name] = option
        break
      }

      lastNestedProperties = new Set()
      index = nextIndex

      if (!optionsTable[intermediateName]) {
        optionsTable[intermediateName] = {
          nestedProperties: lastNestedProperties,
        }
      } else if (optionsTable[intermediateName].nestedProperties) {
        lastNestedProperties = optionsTable[intermediateName].nestedProperties
      } else {
        optionsTable[intermediateName] = {
          nestedProperties: lastNestedProperties,
          option: optionsTable[intermediateName],
        }
      }
    }
  }
}

module.exports = {
  configurationsTable,

  defaults,

  fallbackConfigurations,

  optionsTable,

  configWithOrigin,

  parseErrors,

  generateTelemetry,

  warnInvalidValue,
}

// `dns` is instrumented, so requiring it pulls in the dns plugin, which loads
// `log`, whose bootstrap calls back into `require('./defaults')`. Resolve the
// `lookup` default last — after the exports above are fully built — so that the
// re-entrant require during that cascade sees the complete module instead of a
// half-initialized one.
defaults.lookup = require('dns').lookup
configWithOrigin.set('lookupdefault', {
  name: 'lookup',
  value: defaults.lookup,
  origin: 'default',
  seq_id: seqId++,
})
