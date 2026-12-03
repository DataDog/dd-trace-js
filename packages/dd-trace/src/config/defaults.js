'use strict'

const util = require('util')

const { DD_MAJOR } = require('../../../../version')
const {
  transformers,
  telemetryTransformers,
  setWarnInvalidValue,
} = require('./parsers')
const { decodeValue, getCoreArtifacts, resolveDefaults } = require('./startup')
const core = getCoreArtifacts(DD_MAJOR).config
const catalog = core?.catalog

/** @param {string} name */
function getConfiguration (name) {
  return catalog?.settings[catalog.properties[name] ?? name]
}

/** @param {string} name */
function getTransformer (name) {
  const binding = catalog?.settings[name]?.transform
  return transformers[binding]
}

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
 * @param {import('./startup').StartupLogger} [logger]
 */
function warnInvalidValue (value, optionName, source, baseMessage, error, outcome = 'picked default', logger) {
  const canonicalName = catalog?.options[optionName]?.setting ?? catalog?.properties[optionName] ?? optionName
  const displayValue = catalog?.settings[canonicalName]?.sensitive ? '<redacted>' : value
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
    if (logger?.warn && !error) {
      logger.warn(message)
    } else {
      log ??= require('../log')
      log[error ? 'error' : 'warn'](message)
    }
  }
}
setWarnInvalidValue(warnInvalidValue)

/** @type {import('./config-types').ConfigDefaults} */
const defaults = {
  instrumentationSource: 'manual',
  isServiceUserProvided: false,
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
 */
function generateTelemetry (value = null, origin, optionName, configId) {
  const canonicalName = catalog?.properties[optionName] ?? optionName
  const setting = catalog?.settings[canonicalName]
  const type = setting?.kind.toUpperCase() ?? typeof value
  // Sensitive configurations are excluded from configuration telemetry: their
  // entry is never added to `configWithOrigin`, the single source for every
  // telemetry path (app-started and app-client-configuration-change).
  if (setting?.sensitive) {
    return
  }
  // TODO: Should we not send defaults to telemetry to reduce size?
  // TODO: How to handle aliases/actual names in the future? Optional fields? Normalize the name at intake?
  // TODO: Validate that space separated tags are parsed by the backend. Optimizations would be possible with that.
  // TODO: How to handle telemetry reporting for aliases?
  if (value !== null) {
    if (typeof value === 'object' && parseErrors.has(canonicalName + origin)) {
      value = util.inspect(value, { customInspect: false, getters: false })
    } else if (telemetryTransformers[type]) {
      value = telemetryTransformers[type](value)
    } else if (typeof value === 'object' && value !== null) {
      // Custom optionsTable entries (no `configurationsTable` row, e.g. `logger`)
      // hold opaque user-supplied references that may carry cycles, so avoid
      // traversing them via JSON.stringify.
      value = !setting || setting.programmatic_only
        ? util.inspect(value, { depth: -1 })
        : value instanceof URL ? String(value) : JSON.stringify(value)
    } else if (typeof value === 'function') {
      value = value.name || 'function'
    }
  }
  const telemetryEntry = { name: canonicalName, origin }
  if (configId !== undefined) {
    telemetryEntry.config_id = configId
  }
  storeTelemetry(telemetryEntry, value)
}

/**
 * @param {{name: string, origin: string, config_id?: string, seq_id?: number, value?: unknown,
 *   error?: { code: null, message: string } }} record
 * @param {unknown} value
 */
function storeTelemetry (record, value) {
  record.value = value
  record.seq_id = seqId++
  const key = record.name + record.origin
  const error = parseErrors.get(key)
  if (error) {
    parseErrors.delete(key)
    record.error = error
  }
  configWithOrigin.set(key, record)
}

/**
 * @param {import('./startup').ConfigurationReport} report
 * @param {import('./startup').StartupLogger} logger
 * @param {unknown[]} hostValues
 * @param {Map<string, unknown> | undefined} originalOptions
 * @param {string} [lookup]
 */
function reportConfiguration ({ warnings, telemetry }, logger, hostValues, originalOptions, lookup) {
  if (warnings) {
    for (const { name, origin, message, value, original_option: originalOption } of warnings) {
      const input = originalOption
        ? originalOptions?.get(name)
        : typeof value === 'string' ? value : decodeValue(value, hostValues)
      warnInvalidValue(input, lookup ?? name, origin, message, undefined, undefined, logger)
    }
  }
  if (telemetry) {
    for (const record of telemetry) {
      const { name, origin, value, host, input_name: inputName, config_id: configId } = record
      const original = origin === 'code' ? originalOptions?.get(inputName ?? name) : undefined
      if (value !== undefined && !Object.is(original, -0) &&
        !(typeof original === 'string' && /[\uD800-\uDFFF]/u.test(original))) {
        if (inputName !== undefined) delete record.input_name
        storeTelemetry(record, value !== null && typeof value === 'object' ? decodeValue(value) : value)
      } else if (host) {
        const resolved = decodeValue(host.value, hostValues)
        const raw = resolved !== null && typeof resolved === 'object'
          ? host.input
          : decodeValue(host.parsed, hostValues) ?? resolved
        if (resolved != null || raw !== resolved) generateTelemetry(raw, origin, name, configId)
      } else if (original !== undefined) {
        generateTelemetry(original, origin, name, configId)
      }
    }
  }
}

const preparedDefaults = core?.defaults
if (preparedDefaults === undefined) {
  const snapshot = resolveDefaults(DD_MAJOR, (name, value, origin) => {
    const transform = getTransformer(name)
    return transform ? transform(value, name, origin) : value
  })
  if (snapshot) {
    for (const { property, resolved } of snapshot.settings) {
      defaults[property] = decodeValue(resolved?.value, snapshot.hostValues)
    }
  }
}

if (catalog) {
  for (const [name, { property, programmatic_only: programmaticOnly }] of Object.entries(catalog.settings)) {
    if (preparedDefaults !== undefined) {
      const hostDefault = core.hostDefaults?.[name]
      if (hostDefault === undefined) {
        defaults[property] = decodeValue(preparedDefaults[name])
      } else {
        const transform = getTransformer(name)
        defaults[property] = transform(decodeValue(hostDefault), property, 'default')
      }
    }
    if (!programmaticOnly || Object.hasOwn(defaults, property)) {
      generateTelemetry(defaults[property], 'default', property)
    }
  }
}

module.exports = {
  getConfiguration,
  getTransformer,

  defaults,

  fallbackConfigurations: Object.entries(catalog?.fallbacks ?? {}),

  optionsTable: catalog?.options ?? {},

  configWithOrigin,

  parseErrors,
  reportConfiguration,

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
