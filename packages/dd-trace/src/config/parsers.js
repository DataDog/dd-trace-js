'use strict'

const fs = require('fs')
const { isRegExp } = require('node:util').types

const { DD_MAJOR, NODE_MAJOR } = require('../../../../version')
const tagger = require('../tagger')

let warnInvalidValue
function setWarnInvalidValue (fn) {
  warnInvalidValue = fn
}

// `'b3 single header'` is the legacy spelling of `'b3'`; on v6 it is normalised below.
const VALID_PROPAGATION_STYLES = new Set([
  'datadog', 'tracecontext', 'b3', 'b3 single header', 'b3multi', 'baggage', 'none',
])

const RENAMED_OTEL_TAGS = new Map(
  [
    ['deployment.environment.name', 'env'],
    ['deployment.environment', 'env'],
    ['service.name', 'service'],
    ['service.version', 'version'],
  ]
)

// Node.js fires a timer longer than this after 1 ms instead.
const MAX_TIMEOUT_MS = 2 ** 31 - 1

/**
 * @param {number} value
 * @param {string} optionName
 * @param {string} source
 * @param {number} min
 * @param {number} max
 * @returns {number | undefined}
 */
function integerInRange (value, optionName, source, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    warnInvalidValue(value, optionName, source, `Value must be an integer from ${min} to ${max}`)
    return
  }
  return value
}

function toCase (value, methodName) {
  if (Array.isArray(value)) {
    return value.map(item => {
      return transformers[methodName](item)
    })
  }
  return value[methodName]()
}

const transformers = {
  setGRPCRange (value) {
    if (value == null) {
      return
    }
    value = value.split(',')
    const result = []

    for (const val of value) {
      const dashIndex = val.indexOf('-')
      if (dashIndex === -1) {
        result.push(Number(val))
      } else {
        const start = Number(val.slice(0, dashIndex))
        const end = Number(val.slice(dashIndex + 1))
        for (let i = start; i <= end; i++) {
          result.push(i)
        }
      }
    }
    return result
  },
  toLowerCase (value) {
    return toCase(value, 'toLowerCase')
  },
  /**
   * Normalizes a Feature Flagging configuration source.
   * A blank value is treated as unset so legacy configuration can still apply.
   *
   * @param {string} value
   * @returns {string | undefined}
   */
  configurationSource (value) {
    const normalized = value.trim().toLowerCase()
    return normalized || undefined
  },
  toUpperCase (value) {
    return toCase(value, 'toUpperCase')
  },
  /**
   * @param {unknown} value
   */
  toCamelCase (value) {
    if (Array.isArray(value)) {
      return value.map(item => {
        return transformers.toCamelCase(item)
      })
    }
    if (typeof value === 'object' && value !== null) {
      // RegExp matchers are supported configuration leaves and need their own clone.
      if (isRegExp(value)) {
        return new RegExp(value)
      }
      const result = {}
      for (const [key, innerValue] of Object.entries(value)) {
        const camelCaseKey = key.replaceAll(/_(\w)/g, (_, letter) => letter.toUpperCase())
        result[camelCaseKey] = transformers.toCamelCase(innerValue)
      }
      return result
    }
    return value
  },
  parseOtelTags (object) {
    const tags = {}
    const environment = object['deployment.environment.name'] ?? object['deployment.environment']
    for (const [key, value] of Object.entries(object)) {
      const renamedKey = RENAMED_OTEL_TAGS.get(key)
      tags[renamedKey ?? key] = renamedKey === 'env' ? environment : value
    }
    return tags
  },
  /**
   * Resolves an OpenTelemetry exporter list (e.g. `console,otlp`) to the single exporter the
   * tracer supports. `none` disables export and cannot be combined with any other entry: such a
   * list is invalid and resolves to unset. Otherwise `otlp` anywhere selects OTLP. Other entries
   * are ignored with a warning; a list without a supported entry resolves to unset.
   *
   * @param {string[]} value
   * @param {string} optionName
   * @param {string} source
   * @param {boolean} [reportInvalid]
   * @returns {'none' | 'otlp' | undefined}
   */
  parseOtelExporterList (value, optionName, source, reportInvalid = true) {
    const entries = transformers.toLowerCase(value)

    if (entries.includes('none')) {
      if (entries.every(entry => entry === 'none')) {
        return 'none'
      }
      if (reportInvalid) {
        warnInvalidValue(entries.join(','), optionName, source, "'none' cannot be combined with other exporters")
      }
      return
    }

    const exporter = entries.includes('otlp') ? 'otlp' : undefined

    const ignored = entries.filter(entry => entry !== 'otlp')
    if (ignored.length > 0 && reportInvalid) {
      const outcome = exporter === undefined ? 'picked default' : null
      warnInvalidValue(ignored.join(','), optionName, source, 'Unsupported exporters ignored', undefined, outcome)
    }

    return exporter
  },
  normalizeProfilingEnabled (configValue) {
    if (configValue == null) {
      return
    }
    if (configValue === 'true' || configValue === '1') {
      return 'true'
    }
    if (configValue === 'false' || configValue === '0') {
      return 'false'
    }
    const lowercased = String(configValue).toLowerCase()
    if (lowercased !== configValue) {
      return transformers.normalizeProfilingEnabled(lowercased)
    }
    return configValue
  },
  /**
   * @param {string} value
   * @param {string} optionName
   * @param {string} source
   * @returns {number | 'auto' | undefined}
   */
  normalizeProfilingHeapLimitExtensionSize (value, optionName, source) {
    if (value.toLowerCase() === 'auto') {
      return 'auto'
    }

    const parsed = parsers.INT(value)
    if (parsed === undefined) {
      warnInvalidValue(value, optionName, source, 'Heap limit extension size must be an integer or "auto"')
    }
    return parsed
  },
  /**
   * Parses DD_PROFILING_DEBUG_UPLOAD_COMPRESSION ('on' | 'off' | 'gzip[-1..9]' | 'zstd[-1..22]')
   * into the codec and level the profiler uploads with. The value's shape is already range-checked
   * by the `allowed` pattern, so no validation is needed here.
   *
   * @param {string} value
   * @returns {{ method: string, level: number | undefined }}
   */
  normalizeProfilingUploadCompression (value) {
    let [method, level] = value.toLowerCase().split('-')
    // Default "on" to zstd on Node.js 24+ and gzip earlier. zstd ships everywhere via a Rust
    // compressor, but 24+ has a built-in that runs on libuv worker threads just as gzip does, so it
    // is the least disruptive default.
    if (method === 'on') {
      method = NODE_MAJOR >= 24 ? 'zstd' : 'gzip'
    }
    return { method, level: level ? Number.parseInt(level, 10) : undefined }
  },
  /**
   * A timer length where 0 disables the timer.
   *
   * @param {number} value
   * @param {string} optionName
   * @param {string} source
   * @returns {number | undefined}
   */
  optionalTimeoutMs (value, optionName, source) {
    return integerInRange(value, optionName, source, 0, MAX_TIMEOUT_MS)
  },
  /**
   * @param {number} value
   * @param {string} optionName
   * @param {string} source
   * @returns {number | undefined}
   */
  timeoutMs (value, optionName, source) {
    return integerInRange(value, optionName, source, 1, MAX_TIMEOUT_MS)
  },
  /**
   * @param {number} value
   * @param {string} optionName
   * @param {string} source
   * @returns {number | undefined}
   */
  positiveInteger (value, optionName, source) {
    return integerInRange(value, optionName, source, 1, Number.MAX_SAFE_INTEGER)
  },
  sampleRate (value, optionName, source) {
    const number = Number(value)
    if (Number.isNaN(number) || value === null) {
      warnInvalidValue(value, optionName, source, 'Sample rate invalid')
      return
    }
    const clamped = Math.min(Math.max(number, 0), 1)
    if (clamped !== number) {
      warnInvalidValue(value, optionName, source, 'Sample rate out of range between 0 and 1')
      return clamped
    }
    return number
  },
  readFilePath (raw, optionName, source) {
    const { stackTraceLimit } = Error
    Error.stackTraceLimit = 0
    try {
      return fs.readFileSync(raw, 'utf8')
    } catch (error) {
      warnInvalidValue(raw, optionName, source, 'Error reading path', error)
    } finally {
      Error.stackTraceLimit = stackTraceLimit
    }
  },
  /**
   * Given a string of comma-separated paths, return the array of paths.
   * If a blank path is provided a null is returned to signal that the feature is disabled.
   * An empty array means the feature is enabled but that no rules need to be applied.
   *
   * @param {string | string[]} input
   */
  splitJSONPathRules (input) {
    if (!input || input === '$') return
    if (Array.isArray(input)) return input
    if (input === 'all') return []
    return input.split(',')
  },
  stripColonWhitespace (value) {
    if (Array.isArray(value)) {
      return value.map(item => {
        return transformers.stripColonWhitespace(item)
      })
    }
    // Only whitespace adjacent to a colon is removed; the outer whitespace of the first and
    // last segment stays.
    const parts = value.split(':')
    for (let i = 0; i < parts.length; i++) {
      if (i !== 0) parts[i] = parts[i].trimStart()
      if (i !== parts.length - 1) parts[i] = parts[i].trimEnd()
    }
    return parts.join(':')
  },
  /**
   * @param {string} value
   */
  toURL (value) {
    try {
      return new URL(value)
    } catch {}
  },
  /**
   * @param {string} value
   * @param {string} optionName
   * @param {string} source
   * @returns {string | undefined}
   */
  validateHttpUrl (value, optionName, source) {
    const url = transformers.toURL(value)
    if (url?.protocol === 'http:' || url?.protocol === 'https:') return value
    warnInvalidValue(value, optionName, source, 'Invalid HTTP URL')
  },
  validatePropagationStyles (value, optionName, _source, reportInvalid = true) {
    value = transformers.toLowerCase(value)
    for (let index = 0; index < value.length; index++) {
      const propagator = value[index]
      if (!VALID_PROPAGATION_STYLES.has(propagator)) {
        if (reportInvalid) warnInvalidValue(propagator, optionName, optionName, 'Invalid propagator')
        return
      }
      if (DD_MAJOR >= 6 && propagator === 'b3 single header') {
        value[index] = 'b3'
      }
    }
    return value
  },
  /**
   * Validates like `validatePropagationStyles`, with the OpenTelemetry semantics: an empty list resolves to
   * unset, and `none` disables propagation even when combined with other propagators, as the OpenTelemetry
   * JavaScript SDK does. `DD_TRACE_PROPAGATION_STYLE` keeps its own handling of both.
   *
   * @param {string[]} value
   * @param {string} optionName
   * @param {string} source
   * @param {boolean} [reportInvalid]
   * @returns {string[] | undefined}
   */
  validateOtelPropagators (value, optionName, source, reportInvalid = true) {
    if (value.length === 0) return
    value = transformers.toLowerCase(value)
    if (value.includes('none')) {
      if (reportInvalid && value.some(propagator => propagator !== 'none')) {
        warnInvalidValue(
          value.join(','), optionName, source, "'none' cannot be combined with other propagators",
          undefined, 'disabled propagation'
        )
      }
      return ['none']
    }
    return transformers.validatePropagationStyles(value, optionName, source, reportInvalid)
  },
}

const telemetryTransformers = {
  JSON (object) {
    return (typeof object !== 'object' || object === null) ? object : JSON.stringify(object)
  },
  MAP (object) {
    if (typeof object !== 'object' || object === null) {
      return object
    }
    let result = ''
    for (const [key, value] of Object.entries(object)) {
      result += `${key}:${value},`
    }
    return result.slice(0, -1)
  },
  ARRAY (array) {
    return Array.isArray(array) ? array.join(',') : array
  },
}

const parsers = {
  BOOLEAN (raw) {
    if (raw === 'true' || raw === '1') {
      return true
    }
    if (raw === 'false' || raw === '0') {
      return false
    }
    const lowercased = raw.toLowerCase()
    if (lowercased !== raw) {
      return parsers.BOOLEAN(lowercased)
    }
  },
  INT (raw) {
    const parsed = Math.trunc(raw)
    if (Number.isNaN(parsed)) {
      return
    }
    return parsed
  },
  DECIMAL (raw) {
    const parsed = Number(raw)
    if (Number.isNaN(parsed)) {
      return
    }
    return parsed
  },
  ARRAY (raw, optionName) {
    // TODO: Make the parsing a helper that is reused everywhere.
    const result = []
    if (!raw) {
      return result
    }
    // Dynamic ATR buckets are positional; retain empty slots for downstream validation.
    const preserveEmptyEntries = optionName === 'DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS'
    let valueStart = 0
    for (let i = 0; i < raw.length; i++) {
      const char = raw[i]
      if (char === ',') {
        const value = raw.slice(valueStart, i).trim()
        if (value.length > 0 || preserveEmptyEntries) {
          result.push(value)
        }
        valueStart = i + 1
      }
    }
    if (valueStart < raw.length || preserveEmptyEntries) {
      const value = raw.slice(valueStart).trim()
      if (value.length > 0 || preserveEmptyEntries) {
        result.push(value)
      }
    }
    return result
  },
  MAP (raw, optionName) {
    /** @type {Record<string, string>} */
    const entries = {}
    if (!raw) {
      return entries
    }
    let valueSeparator = ':'
    if (optionName.startsWith('OTEL_')) {
      // OTEL spec uses `key=value,key=value`
      // (https://opentelemetry.io/docs/specs/otel/protocol/exporter/#specifying-headers-via-environment-variables),
      // while DD uses `key:value,key:value`. Parse OTEL-prefixed options with `=` so downstream code
      // receives a proper map and telemetry reports the parsed entries. The char-by-char loop
      // avoids the allocations that `split(',')` + `indexOf('=')` do per pair.
      valueSeparator = '='
    } else if (optionName === 'DD_TAGS' && !raw.includes(',')) {
      // DD_TAGS is a special case. It may be a map of key-value pairs separated by spaces.
      raw = raw.replaceAll(/\s+/g, ',')
    }
    if (valueSeparator === '=' && raw.includes('%')) {
      try {
        tagger.add(entries, raw, valueSeparator, true)
      } catch {
        return
      }
    } else {
      tagger.add(entries, raw, valueSeparator)
    }
    return entries
  },
  JSON (raw) {
    const { stackTraceLimit } = Error
    Error.stackTraceLimit = 0
    try {
      return JSON.parse(raw)
    } catch {
      // ignore
    } finally {
      Error.stackTraceLimit = stackTraceLimit
    }
  },
  STRING (raw) {
    return raw
  },
}

const programmaticTypeCoercions = {
  /**
   * @param {unknown} value
   */
  BOOLEAN (value) {
    if (typeof value === 'boolean') {
      return value
    }
    if (typeof value === 'string') {
      return parsers.BOOLEAN(value)
    }
  },
  /**
   * @param {unknown} value
   */
  INT (value) {
    if (typeof value === 'number' || typeof value === 'string' && value.trim() !== '') {
      return parsers.INT(value)
    }
  },
  /**
   * @param {unknown} value
   */
  DECIMAL (value) {
    if (typeof value === 'number' || typeof value === 'string' && value.trim() !== '') {
      return parsers.DECIMAL(value)
    }
  },
  /**
   * @param {unknown} value
   */
  STRING (value) {
    if (typeof value === 'string') {
      return value
    }
    if (typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) {
      return String(value)
    }
  },
  /**
   * @param {unknown} value
   */
  FUNCTION (value) {
    if (typeof value === 'function') {
      return value
    }
  },
  /**
   * @param {unknown} value
   */
  ARRAY (value) {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item !== 'string' && typeof item !== 'number' && typeof item !== 'boolean') {
          return
        }
      }
      return value
    }
  },
  /**
   * @param {unknown} value
   */
  MAP (value) {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return value
    }
  },
  /**
   * @param {unknown} value
   */
  JSON (value) {
    if (typeof value === 'object' && value !== null) {
      return value
    }
  },
  /**
   * Keeps any value as given, for an option that its consumer validates.
   *
   * @param {unknown} value
   */
  PASSTHROUGH (value) {
    return value
  },
}

module.exports = {
  VALID_PROPAGATION_STYLES,
  parsers,
  programmaticTypeCoercions,
  transformers,
  telemetryTransformers,
  setWarnInvalidValue,
}
