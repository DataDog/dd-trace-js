'use strict'

const fs = require('node:fs')
const os = require('node:os')
const { URL, format } = require('node:url')

const { channel } = require('dc-polyfill')

const exporters = require('../../../../ext/exporters')
const createRfdc = require('../../../../vendor/dist/rfdc')
const uuid = require('../../../../vendor/dist/crypto-randomuuid') // we need to keep the old uuid dep because of cypress
const set = require('../../../datadog-core/src/utils/src/set')
const { DD_MAJOR, NODE_MAJOR } = require('../../../../version')
const log = require('../log')
const { errorChannel, errorRecordChannel, warnChannel } = require('../log/channels')
const { warn } = require('../log/writer')
const pkg = require('../pkg')
const { isTrue } = require('../util')
const telemetry = require('../telemetry')
const telemetryMetrics = require('../telemetry/metrics')
const {
  getServerlessPlatform,
  getServerlessPlatformTags,
  IS_SERVERLESS,
  IS_AWS_LAMBDA,
  getIsGCPFunction,
  getIsAzureFunction,
} = require('../serverless')
const { ORIGIN_KEY, DATADOG_MINI_AGENT_PATH } = require('../constants')
const { usesOtlpTraceExporter } = require('../exporter')
const { appendRules } = require('../payload-tagging/config')
const { createSiteUrl } = require('../exporters/common/url')
const { getUnsupportedRuntime } = require('../debugger/unsupported-runtime')
const ConfigBase = require('./config-base')
const {
  getConfiguredEnvName,
  getEnvironmentVariable,
  getEnvironmentVariables,
  getStableConfigSources,
  getStartupEnvironment,
  getValueFromEnvSources,
  hasDeprecatedSettings,
} = require('./helper')
const {
  defaults,
  fallbackConfigurations,
  configurationsTable,
  optionsTable,
  configWithOrigin,
  parseErrors,
  generateTelemetry,
  warnInvalidValue,
} = require('./defaults')
const { normalizeService } = require('./normalize-service')
const { programmaticTypeCoercions, transformers } = require('./parsers')
const {
  createStartupSession,
  decodeValue,
  getCoreArtifacts,
  hasStartupResolver,
  resolveInitialConfig,
  resolveStartup,
} = require('./startup')

const rfdc = createRfdc({
  proto: false,
  circles: false,
  constructorHandlers: [[RegExp, transformers.toCamelCase]],
})

const TEST_OPTIMIZATION_WORKER_EXPORTERS = new Set([
  exporters.CUCUMBER_WORKER,
  exporters.JEST_WORKER,
  exporters.MOCHA_WORKER,
  exporters.PLAYWRIGHT_WORKER,
  exporters.VITEST_WORKER,
])

let runtimeId

channel('datadog:identity:update').subscribe(refreshRuntimeId)

/**
 * Lazily generates the process-wide runtime ID on first access instead of at module load,
 * so modules that merely require this file without constructing a Config never pay for it.
 *
 */
function getRuntimeId () {
  runtimeId ??= uuid()
  return runtimeId
}

const tracerMetrics = telemetryMetrics.manager.namespace('tracers')

/**
 * @typedef {'default'
 * | 'code'
 * | 'remote_config'
 * | 'calculated'
 * | 'env_var'
 * | 'local_stable_config'
 * | 'fleet_stable_config'} TelemetrySource
 * @typedef {'remote_config' | 'calculated'} RevertibleTelemetrySource
 * @typedef {Exclude<import('./startup').StartOrigin, 'code'>} StartupEnvOrigin
 * @typedef {[typeof process.env | undefined, StartupEnvOrigin, string | undefined]} StartupEnvSource
 * @typedef {{ parsed: unknown, transformed: unknown }} StartupHostResult
 * @typedef {import('../../../../index').TracerOptions} TracerOptions
 * @typedef {import('./config-types').ConfigKey} ConfigKey
 * @typedef {import('./config-types').ConfigPath} ConfigPath
 * @typedef {import('./config-types').ConfigurationOption} ConfigurationOption
 * @typedef {{
 *   value: import('./config-types').ConfigPathValue<ConfigPath>,
 *   source: TelemetrySource,
 *   configId?: string,
 * }} TrackedConfigEntry
 * @typedef {{
 *   baseValuesByPath: Partial<Record<ConfigPath, TrackedConfigEntry>>,
 *   remote_config: Set<ConfigPath>,
 *   calculated: Set<ConfigPath>,
 * }} ChangeTracker
 */

/** @type {Config | null} */
let configInstance = null

// Fires whenever remote config applies a new value; profiling and other RC-driven consumers
// subscribe here instead of proxy.js hardcoding a call into each of them.
const configUpdateChannel = channel('datadog:config:update')

// An entry that is undefined means it is the default value.
/** @type {Map<ConfigPath, TelemetrySource>} */
const trackedConfigOrigins = new Map()
const emptyOptions = Object.freeze({})

// ChangeTracker tracks the changes to the config up to programmatic options (code).
/** @type {ChangeTracker} */
const changeTracker = {
  baseValuesByPath: {},
  remote_config: new Set(),
  calculated: new Set(),
}

/**
 * @param {Config} config
 * @param {RevertibleTelemetrySource} source
 */
function undo (config, source) {
  for (const name of changeTracker[source]) {
    if (trackedConfigOrigins.get(name) !== source) continue

    const entry = changeTracker.baseValuesByPath[name] ?? {
      source: 'default',
      value: defaults[name],
      configId: undefined,
    }
    setAndTrack(config, name, entry.value, undefined, entry.source, entry.configId)
  }
}

function get (object, path) {
  // Fast path for simple property access.
  if (object[path] !== undefined) {
    return object[path]
  }
  let index = 0
  while (true) {
    const nextIndex = path.indexOf('.', index)
    if (nextIndex === -1) {
      return object[path.slice(index)]
    }
    object = object[path.slice(index, nextIndex)]
    index = nextIndex + 1
  }
}

/**
 * @param {Config} config
 * @template {ConfigPath} TPath
 * @param {TPath} name
 * @param {import('./config-types').ConfigPathValue<TPath>} value
 * @param {unknown} [rawValue]
 * @param {TelemetrySource} [source]
 * @param {string} [configId]
 * @param {import('./startup').ConfigurationRecord} [record]
 */
function setAndTrack (config, name, value, rawValue = value, source = 'calculated', configId, record) {
  // envs can not be undefined
  if (value == null) {
    // TODO: This works as before while ignoring undefined programmatic options is not ideal.
    if (source !== 'default') {
      if (rawValue !== value) {
        generateTelemetry(rawValue, source, name, configId, record)
      }
      return
    }
  } else if (source === 'calculated' || source === 'remote_config') {
    if (source === 'calculated' && value === get(config, name)) {
      return
    }
    changeTracker[source].add(name)
  } else {
    // Programmatic-only options (e.g. logger, lookup, plugins) have no row in
    // `configurationsTable` and hold opaque user-supplied references that may
    // carry cycles or non-plain prototypes — for example a winston Logger
    // extends a Transform stream. Use a reference for these instead of cloning.
    const copy = typeof value === 'object' && value !== null && name in configurationsTable
      ? rfdc(value)
      : value
    changeTracker.baseValuesByPath[name] = { value: copy, source, configId }
  }
  set(config, name, value)

  generateTelemetry(rawValue, source, name, configId, record)
  if (source === 'default') {
    trackedConfigOrigins.delete(name)
  } else {
    trackedConfigOrigins.set(name, source)
  }
}

/**
 * @param {import('./startup').DiagnosticProblem} problem
 * @param {string} name
 * @param {import('./startup').CoreOrigin} origin
 * @param {string} type
 * @param {unknown} input
 * @param {unknown} parsed
 */
function warnStartupDiagnostic (problem, name, origin, type, input, parsed) {
  switch (problem.kind) {
    case 'invalid_value':
      warnInvalidValue(input, name, origin, `Invalid ${type} input`)
      break
    case 'disallowed_value':
      warnInvalidValue(parsed, name, origin, 'Invalid value')
      break
    case 'transform_warning':
      warnInvalidValue(parsed, name, origin, problem.message)
      break
  }
}

/**
 * @param {string} name
 * @param {unknown} value
 * @param {import('./startup').CoreOrigin} origin
 */
function transformEnvironment (name, value, origin) {
  return configurationsTable[name].transformer(value, name, origin)
}

/**
 * @param {{ diagnostics: import('./startup').Diagnostic[], sources: import('./startup').SourceEvent[] }} snapshot
 * @param {unknown[]} hostValues
 * @param {Map<string, unknown>} [originalOptions]
 */
function reportStartupDiagnostics (snapshot, hostValues, originalOptions) {
  for (const { name, input_name: inputName, origin, problem } of snapshot.diagnostics) {
    if (problem.kind === 'transform_rejected') {
      continue
    }
    if (problem.kind === 'unknown_option') {
      log.warn('Unknown option %s with value %o', name, originalOptions?.get(name))
      continue
    }

    const event = snapshot.sources.find(entry => entry.name === name && entry.origin === origin)
    const type = origin === 'code' ? optionsTable[inputName ?? name].type : configurationsTable[name].type
    const raw = origin === 'code' ? originalOptions?.get(inputName ?? name) : event?.input
    warnStartupDiagnostic(problem, inputName ?? name, origin, type, raw, decodeValue(event?.parsed, hostValues))
  }
}

/**
 * @param {import('./config-types').ConfigurationOption} entry
 * @param {import('./prepare-core-manifest').CodeRule | undefined} rule
 * @param {unknown} value
 * @returns {import('./startup').WireValue | undefined}
 */
function encodePortableOption (entry, rule, value) {
  if (rule === undefined) {
    return
  }
  if (typeof value === 'string') {
    // Preserve JavaScript strings that cannot cross the UTF-8 boundary.
    const unsupported = rule.asciiOnly ? /[\u0080-\uFFFF]/ : /[\uD800-\uDFFF]/u
    if (unsupported.test(value)) {
      return
    }
    return { kind: 'string', value }
  }
  if (typeof value === 'boolean') {
    return { kind: 'boolean', value }
  }
  if (typeof value !== 'number' || Number.isNaN(value)) {
    return
  }
  if (!Number.isFinite(value)) {
    return { kind: 'number', value: value < 0 ? '-Infinity' : 'Infinity' }
  }
  if (Object.is(value, -0) && (entry.type === 'INT' || entry.type === 'DECIMAL')) {
    return { kind: 'string', value: '-0' }
  }
  return { kind: 'number', value }
}

/**
 * @param {Iterable<string>} properties
 * @param {unknown} value
 */
function hasNestedOptions (properties, value) {
  if (typeof value === 'object' && value !== null) {
    for (const property of properties) {
      if (Object.hasOwn(value, property)) {
        return true
      }
    }
  }
  return false
}

/** @typedef {{ entry: import('./config-types').ConfigurationOption, name: string, value: unknown }} StartupOption */
/** @typedef {{ entry?: import('./config-types').ConfigurationOption, name: string, value: unknown }} OptionInput */

/**
 * @param {TracerOptions} options
 * @param {string} [root]
 * @returns {Generator<OptionInput, void, unknown>}
 * @yields {OptionInput} The next observed programmatic value.
 */
function * walkStartupOptions (options, root = '') {
  for (const [name, value] of Object.entries(options)) {
    const fullName = root ? `${root}.${name}` : name
    let entry = optionsTable[fullName]
    if (entry?.nestedProperties) {
      if (hasNestedOptions(entry.nestedProperties, value)) {
        yield * walkStartupOptions(value, fullName)
        continue
      }
      if (!entry.option && fullName === 'tracePropagationStyle') {
        yield * walkStartupOptions({ inject: value, extract: value }, fullName)
        continue
      }
      entry = entry.option
    }
    if (!entry || value !== undefined) yield { entry, name: fullName, value }
  }
}

/** @typedef {import('./startup').SourceEvent & {problem?: import('./startup').DiagnosticProblem}} ResolvedOption */

/**
 * @param {Array<[string, unknown]>} entries
 * @param {string} root
 */
function resolvePortableOptions (entries, root) {
  if (entries.length === 0) return

  const codeRules = getCoreArtifacts(DD_MAJOR).config?.codeRules
  if (codeRules === undefined) return

  /**
   * @type {{ entries: import('./startup').StartEntry[],
   *   rules: Record<string, import('./prepare-core-manifest').PreparedDefinition[]> } | undefined}
   */
  let selected
  for (const [name, value] of entries) {
    const fullName = root ? `${root}.${name}` : name
    const entry = optionsTable[fullName]
    if (!entry?.canonicalName || entry.nestedProperties) {
      continue
    }
    const rule = codeRules[entry.canonicalName]
    const encoded = encodePortableOption(entry, rule, value)
    if (encoded === undefined) {
      continue
    }
    if (selected === undefined) {
      if (!hasStartupResolver(DD_MAJOR, log)) {
        return
      }
      selected = { entries: [], rules: Object.create(null) }
    }

    selected.entries.push({ name: fullName, value: encoded })
    selected.rules[entry.canonicalName] = rule.definitions
  }
  if (selected === undefined) {
    return
  }

  const snapshot = resolveStartup([{ origin: 'code', entries: selected.entries }],
    DD_MAJOR, undefined, log, selected.rules)
  if (snapshot === undefined) return

  /** @type {Map<string, ResolvedOption>} */
  const results = new Map()
  for (const event of snapshot.sources) {
    results.set(event.input_name ?? event.name, event)
  }
  for (const { name, input_name: inputName, problem } of snapshot.diagnostics) {
    const result = results.get(inputName ?? name)
    if (result) result.problem = problem
  }
  return results
}

/**
 * @param {import('./config-types').ConfigurationOption} entry
 * @param {string} name
 * @param {unknown} value
 * @param {import('./startup').CoreOrigin} origin
 */
function transformProgrammaticOption (entry, name, value, origin) {
  const coerced = programmaticTypeCoercions[entry.type](value)
  if (coerced === undefined && value !== undefined) {
    warnInvalidValue(value, name, origin, `Invalid ${entry.type} input`)
  }
  return coerced !== undefined && entry.transformer ? entry.transformer(coerced, name, origin) : coerced
}

/**
 * @param {import('./config-types').ConfigurationOption} entry
 * @param {string} name
 * @param {unknown} value
 */
function resolveHostOption (entry, name, value) {
  if (value === undefined) {
    return
  }
  if (!hasStartupResolver(DD_MAJOR, log)) {
    return transformProgrammaticOption(entry, name, value, 'code')
  }

  let completed = false
  /** @type {unknown} */
  let result
  /** @type {import('./startup').HostTransformer} */
  const transform = (_canonicalName, input, origin) => {
    result = transformProgrammaticOption(entry, name, input, origin)
    completed = true
    return result
  }

  const snapshot = resolveStartup([{ origin: 'code', entries: [{ name, value: { kind: 'host', value: 0 } }] }],
    DD_MAJOR, transform, log, {
      [entry.canonicalName ?? name]: [{
        type: 'host',
        configurationNames: [name],
        internalPropertyName: entry.property,
        transform: 'node.programmatic',
      }],
    }, [value])
  if (!completed) {
    return transformProgrammaticOption(entry, name, value, 'code')
  }
  return snapshot ? decodeValue(snapshot.settings[0]?.resolved?.value, snapshot.hostValues) : result
}

module.exports = getConfig

// We extend from ConfigBase to make our types work
class Config extends ConfigBase {
  /**
   * parsed DD_TAGS, usable as a standalone tag set across products
   * @type {Record<string, string>}
   */
  #parsedDdTags

  /**
   * Options already explained as deactivated, so recalculating the config doesn't repeat the explanation
   * @type {Set<ConfigPath>}
   */
  #explainedDeactivations = new Set()

  /**
   * @type {Record<string, string>}
   */
  get parsedDdTags () {
    return this.#parsedDdTags
  }

  /**
   * @param {TracerOptions} [options]
   */
  constructor (options = emptyOptions) {
    super()

    const configEnvSources = getStableConfigSources()
    this.stableConfig = {
      fleetEntries: configEnvSources.fleetStableConfig ?? {},
      localEntries: configEnvSources.localStableConfig ?? {},
      warnings: configEnvSources.stableConfigWarnings,
    }

    // Configure the logger first so it can be used to warn about other configs
    // TODO: Implement auto buffering of inside of log module before first
    // configure call. That way the logger is always available and the
    // application doesn't need to configure it first and the configuration
    // happens inside of config instead of inside of log module. If the logger
    // is not deactivated, the buffered logs would be discarded. That way stable
    // config warnings can also be logged directly and do not need special
    // handling.
    this.debug = log.configure(options, 'bootstrap')

    // Process stable config warnings, if any
    const stableConfigWarnings = this.stableConfig?.warnings
    if (stableConfigWarnings) {
      for (const warning of stableConfigWarnings) {
        log.warn(warning)
      }
    }

    this.#applyDefaults()
    if (!this.#applyInitialConfig(options, configEnvSources)) {
      this.#applyStartupEnvs(configEnvSources.localConfigId, configEnvSources.fleetConfigId)

      // Experimental options are applied first, so they can be overridden by non-experimental options.
      // TODO: When using programmatic options, check if there is a higher
      // priority name in the same options object. Use the highest priority name.
      const { experimental, ...rest } = options
      if (experimental) {
        // @ts-expect-error - Difficult to type this correctly.
        this.#applyOptions(experimental, 'experimental')
      }
      this.#applyOptions(rest)
    }
    this.#applyCalculated()

    warnWrongOtelSettings()

    parseErrors.clear()
  }

  #applyDefaults () {
    for (const [name, value] of Object.entries(defaults)) {
      set(this, name, value)
    }
  }

  /**
   * @param {TracerOptions} options
   * @param {ReturnType<typeof getStableConfigSources>} sources
   */
  #applyInitialConfig (options, sources) {
    if (!hasStartupResolver(DD_MAJOR, log) ||
        hasDeprecatedSettings(this.stableConfig.localEntries) ||
        hasDeprecatedSettings(this.stableConfig.fleetEntries)) {
      return false
    }
    const rules = getCoreArtifacts(DD_MAJOR).config?.codeRules
    if (rules === undefined) {
      return false
    }
    const observed = options !== emptyOptions ||
      warnChannel.hasSubscribers || errorChannel.hasSubscribers || errorRecordChannel.hasSubscribers
    /** @type {StartupOption[]} */
    const hostValues = []
    /** @type {Map<string, unknown>} */
    const originalOptions = new Map()
    const optionInputs = (function * () {
      const { experimental, ...rest } = options
      if (experimental) {
        // @ts-expect-error - Difficult to type this correctly.
        yield * walkStartupOptions(experimental, 'experimental')
      }
      yield * walkStartupOptions(rest)
    })()
    let appliedSources = 0
    let readingOptions = false
    /** @type {import('./startup').Setting[] | undefined} */
    let sensitiveSettings
    /** @type {OptionInput | undefined} */
    let pendingOption
    /** @type {{ value: unknown } | undefined} */
    let completedTransform
    /** @param {OptionInput} option */
    const encodeOption = ({ name, entry, value }) => {
      originalOptions.set(name, value)
      if (!entry) {
        return { name, value: /** @type {const} */ ({ kind: 'string', value: '' }) }
      }
      const rule = entry.canonicalName ? rules[entry.canonicalName] : undefined
      const encoded = encodePortableOption(entry, rule, value) ?? /** @type {const} */ ({
        kind: 'host', value: hostValues.push({ entry, name, value }) - 1,
      })
      return { name, value: encoded }
    }

    /** @type {import('./startup').StableEntry[]} */
    const stableEntries = []
    for (const [values, source, configId] of /** @type {const} */ ([
      [this.stableConfig.localEntries, 'local_stable_config', sources.localConfigId],
      [this.stableConfig.fleetEntries, 'fleet_stable_config', sources.fleetConfigId],
    ])) {
      for (const [name, value] of Object.entries(values)) {
        stableEntries.push({ name, value, source, config_id: configId ?? null })
      }
    }
    /** @type {import('./startup').StartupObserver | undefined} */
    const observe = observed
      ? (observation, values) => {
          reportStartupDiagnostics(observation, values, originalOptions)
          sensitiveSettings = observation.sensitive_settings
          const { sources, telemetry: records } = observation
          for (let index = 0; index < sources.length; index++) {
            this.#applyStartupSource(sources[index], values, originalOptions, records?.[index])
          }
          appliedSources += sources.length
          if (observation.phase === 'environment') {
            return { environment: getStartupEnvironment() }
          }
          if (observation.phase === 'diagnostics') {
            return
          }
          readingOptions = true
          completedTransform = undefined
          const option = optionInputs.next()
          pendingOption = option.done ? undefined : option.value
          return pendingOption ? { options: [encodeOption(pendingOption)], more: true } : { options: [] }
        }
      : undefined
    const snapshot = resolveInitialConfig({
      environment: observed ? undefined : getStartupEnvironment(),
      stableConfig: { entries: stableEntries, warnings: sources.stableConfigWarnings ?? [] },
      hostValues,
      observe,
    }, DD_MAJOR, (name, value, origin) => {
      if (origin === 'code') {
        const option = /** @type {StartupOption} */ (value)
        const transformed = transformProgrammaticOption(option.entry, option.name, option.value, origin)
        completedTransform = { value: transformed }
        return transformed
      }
      return transformEnvironment(name, value, origin)
    }, log)

    if (!snapshot) {
      if (!readingOptions) {
        return false
      }
      this.#applyStartupSettings(sensitiveSettings ?? [], hostValues)
      if (pendingOption) {
        this.#applyRemainingStartupOption(pendingOption, completedTransform)
      }
      for (const option of optionInputs) {
        this.#applyRemainingStartupOption(option)
      }
      return true
    }
    this.#applyStartupSnapshot(snapshot, originalOptions, appliedSources)
    return true
  }

  /**
   * @param {OptionInput} option
   * @param {{ value: unknown }} [completedTransform]
   */
  #applyRemainingStartupOption ({ entry, name, value }, completedTransform) {
    if (!entry) {
      log.warn('Unknown option %s with value %o', name, value)
      return
    }
    const transformed = completedTransform
      ? completedTransform.value
      : transformProgrammaticOption(entry, name, value, 'code')
    setAndTrack(this, entry.property ?? name, transformed, value, 'code')
  }

  /**
   * @param {string | undefined} localConfigId
   * @param {string | undefined} fleetConfigId
   */
  #applyStartupEnvs (localConfigId, fleetConfigId) {
    const { localEntries, fleetEntries } = this.stableConfig
    /** @type {StartupEnvSource[]} */
    const sources = [
      [localEntries, 'local_stable_config', localConfigId],
      [undefined, 'env_var', undefined],
      [fleetEntries, 'fleet_stable_config', fleetConfigId],
    ]

    // Log callbacks can change later environment sources during startup.
    if (warnChannel.hasSubscribers || errorChannel.hasSubscribers || errorRecordChannel.hasSubscribers) {
      this.#applyOrderedStartupEnvs(sources)
      return
    }

    /**
     * @type {Array<{ origin: StartupEnvOrigin, configId?: string, entries: Array<[string, string]>,
     *   originalEntries?: Array<[string, string]> }>}
     */
    const batches = []
    for (const [source, origin, configId] of sources) {
      /** @type {import('./helper').StartupEnvInputs} */
      const startupInputs = {}
      const envs = getEnvironmentVariables(source, true, startupInputs)
      const entries = /** @type {Array<[string, string]>} */ (Object.entries(envs))
      if (entries.length > 0) {
        const originalEntries = startupInputs.entries?.every(([, value]) => typeof value === 'string')
          ? /** @type {Array<[string, string]>} */ (startupInputs.entries)
          : undefined
        batches.push({ origin, configId, entries, originalEntries })
      }
    }
    if (batches.length === 0) {
      return
    }

    /** @type {Map<string, StartupHostResult> | undefined} */
    let hostResults
    if (hasStartupResolver(DD_MAJOR, log)) {
      const layers = batches.map(({ origin, configId, entries, originalEntries }) => ({
        origin,
        entries: (originalEntries ?? entries).map(([name, value]) => ({ name, value, config_id: configId })),
      }))
      /** @type {import('./startup').HostTransformer} */
      const transform = (name, parsed, origin) => {
        const transformed = transformEnvironment(name, parsed, origin)
        hostResults ??= new Map()
        hostResults.set(`${origin}:${name}`, { parsed, transformed })
        return transformed
      }
      const snapshot = resolveStartup(layers, DD_MAJOR, transform, log)
      if (snapshot) {
        this.#applyStartupSnapshot(snapshot)
        return
      }
    }
    for (const { origin, configId, entries } of batches) {
      for (const [name, value] of entries) {
        this.#applyEnv(name, value, origin, configId, hostResults?.get(`${origin}:${name}`))
      }
    }
  }

  /**
   * @param {StartupEnvSource[]} sources
   */
  #applyOrderedStartupEnvs (sources) {
    let resolve
    /** @type {StartupHostResult | undefined} */
    let hostResult
    /** @type {import('./startup').HostTransformer} */
    const transform = (name, value, origin) => {
      const transformed = transformEnvironment(name, value, origin)
      hostResult = { parsed: value, transformed }
      return transformed
    }

    for (const [source, origin, configId] of sources) {
      const entries = /** @type {Array<[string, string]>} */ (Object.entries(getEnvironmentVariables(source, true)))
      for (const [name, value] of entries) {
        resolve ??= createStartupSession(DD_MAJOR, log) ?? false
        hostResult = undefined
        if (resolve) {
          const snapshot = resolve({ origin, entries: [{ name, value, config_id: configId }] }, transform)
          if (snapshot) {
            this.#applyStartupSnapshot(snapshot)
            continue
          }
          resolve = false
        }
        // A failed resume can follow an already executed host callback.
        this.#applyEnv(name, value, origin, configId, hostResult)
      }
    }
  }

  /**
   * @param {import('./startup').StartupSnapshot} snapshot
   * @param {Map<string, unknown>} [originalOptions]
   * @param {number} [appliedSources]
   */
  #applyStartupSnapshot (snapshot, originalOptions, appliedSources = 0) {
    const { settings, sources: events, hostValues, telemetry: records } = snapshot
    reportStartupDiagnostics(snapshot, hostValues, originalOptions)

    const tracked = new Set()
    for (let index = 0; index < events.length; index++) {
      const event = events[index]
      if (index >= appliedSources) {
        this.#applyStartupSource(event, hostValues, originalOptions, records?.[index])
      }
      tracked.add(event.name)
    }
    this.#applyStartupSettings(settings, hostValues, tracked)
  }

  /**
   * @param {import('./startup').Setting[]} settings
   * @param {unknown[]} hostValues
   * @param {Set<string>} [tracked]
   */
  #applyStartupSettings (settings, hostValues, tracked) {
    for (const { name, property, resolved } of settings) {
      if (resolved && !tracked?.has(name)) {
        const path = /** @type {ConfigPath} */ (property)
        setAndTrack(this, path, decodeValue(resolved.value, hostValues), undefined, resolved.origin, resolved.config_id)
      }
    }
  }

  /**
   * @param {import('./startup').SourceEvent} event
   * @param {unknown[]} hostValues
   * @param {Map<string, unknown>} [originalOptions]
   * @param {import('./startup').ConfigurationRecord} [record]
   */
  #applyStartupSource (event, hostValues, originalOptions, record) {
    const { name, input_name: inputName, origin, value: encoded, parsed, input, config_id: configId } = event
    const value = decodeValue(encoded, hostValues)
    let rawValue = value
    if (origin === 'code') {
      rawValue = originalOptions?.get(inputName ?? name)
    } else if (origin !== 'default') {
      rawValue = value !== null && typeof value === 'object' ? input : decodeValue(parsed, hostValues) ?? value
    }
    const property = configurationsTable[name]?.property ?? name
    if (origin === 'code' && Object.is(rawValue, -0)) {
      record = undefined
    }
    setAndTrack(this, property, value, rawValue, origin, configId, record)
  }

  /**
   * @param {import('./helper').TracerEnv} envs
   * @param {'env_var' | 'local_stable_config' | 'fleet_stable_config' | 'remote_config'} source
   */
  #applyEnvs (envs, source) {
    for (const [name, value] of Object.entries(envs)) {
      this.#applyEnv(name, value, source)
    }
  }

  /**
   * @param {string} name
   * @param {string} value
   * @param {StartupEnvOrigin | 'remote_config'} source
   * @param {string} [configId]
   * @param {StartupHostResult} [hostResult]
   */
  #applyEnv (name, value, source, configId, hostResult) {
    const entry = configurationsTable[name]
    const parsed = hostResult ? hostResult.parsed : entry.parser(value, name, source)
    const transformed = hostResult
      ? hostResult.transformed
      : parsed !== undefined && entry.transformer ? entry.transformer(parsed, name, source) : parsed
    const rawValue = transformed !== null && typeof transformed === 'object' ? value : parsed
    setAndTrack(this, entry.property ?? name, transformed, rawValue, source, configId)
  }

  /**
   * @param {TracerOptions} options
   * @param {string} [root]
   */
  #applyOptions (options, root = '') {
    const entries = Object.entries(options)
    const portable = resolvePortableOptions(entries, root)
    for (const [name, value] of entries) {
      const fullName = root ? `${root}.${name}` : name
      let entry = optionsTable[fullName]
      if (!entry) {
        log.warn('Unknown option %s with value %o', fullName, value)
        continue
      }

      if (entry.nestedProperties) {
        if (hasNestedOptions(entry.nestedProperties, value)) {
          this.#applyOptions(value, fullName)
          continue
        }
        if (entry.option) {
          entry = entry.option
        } else {
          if (fullName === 'tracePropagationStyle') {
            // TracePropagationStyle is special. It is a single option that is used to set both inject and extract.
            // TODO: Consider what to do with this later
            // @ts-expect-error - Difficult to type this correctly.
            this.#applyOptions({ inject: value, extract: value }, 'tracePropagationStyle')
          } else {
            log.warn('Unknown option %s with value %o', fullName, value)
          }
          continue
        }
      }
      const resolved = portable?.get(fullName)
      let transformed
      if (resolved) {
        if (resolved.problem) {
          warnStartupDiagnostic(resolved.problem, fullName, 'code', entry.type, value, decodeValue(resolved.parsed))
        }
        transformed = decodeValue(resolved.value)
      } else {
        transformed = resolveHostOption(entry, fullName, value)
      }
      setAndTrack(this, entry.property ?? name, transformed, value, 'code')
    }
  }

  /**
   * Set the configuration with SDK_CONFIGURATION remote config settings.
   * Resolves env-var names via `configurationsTable`, since this payload is keyed by env var name.
   *
   * @param {Partial<Record<import('./helper').SupportedEnvKey, string>>|null} options - Env-var-keyed
   *   configs received via the SDK_CONFIGURATION remote config product, or null to reset all remote configuration
   */
  setRemoteConfig (options) {
    // Replace the complete RC layer so omitted fields fall back to their previous source.
    // TODO: Remove this reset once forward-fixing configurations explicitly unapply removed values.
    undo(this, 'remote_config')

    // Special case: if options is null, nothing to apply
    // This happens when all remote configs are removed
    if (options !== null) {
      // Resolve aliases and drop configs this tracer version doesn't recognize
      this.#applyEnvs(getEnvironmentVariables(options, true), 'remote_config')
    }

    this.#applyCalculated()
    configUpdateChannel.publish(this)
  }

  /**
   * @param {ConfigPath} name
   */
  getOrigin (name) {
    return trackedConfigOrigins.get(name) ?? 'default'
  }

  // Handles values calculated from a mixture of options and env vars
  #applyCalculated () {
    undo(this, 'calculated')

    if (this.isCiVisibility) {
      setAndTrack(this, 'appsec.DD_APPSEC_ENABLED', false)
      setAndTrack(this, 'iast.DD_IAST_ENABLED', false)
      setAndTrack(this, 'llmobs.DD_LLMOBS_ENABLED', false)
      setAndTrack(this, 'aiguard.DD_AI_GUARD_ENABLED', false)
    }

    if (this.featureFlags.DD_FEATURE_FLAGS_ENABLED &&
        !trackedConfigOrigins.has('featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE') &&
        trackedConfigOrigins.has('featureFlags.DD_EXPERIMENTAL_FLAGGING_PROVIDER_ENABLED')) {
      if (this.featureFlags.DD_EXPERIMENTAL_FLAGGING_PROVIDER_ENABLED) {
        setAndTrack(this, 'featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE', 'remote_config')
      } else {
        setAndTrack(this, 'featureFlags.DD_FEATURE_FLAGS_ENABLED', false)
      }
    }

    const configurationSource = this.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE
    if (this.featureFlags.DD_FEATURE_FLAGS_ENABLED &&
        configurationSource !== 'agentless' &&
        configurationSource !== 'remote_config') {
      warnInvalidValue(
        configurationSource,
        'DD_FEATURE_FLAGS_CONFIGURATION_SOURCE',
        this.getOrigin('featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE'),
        'Unsupported Feature Flagging configuration source',
        undefined,
        'provider disabled'
      )
      setAndTrack(this, 'featureFlags.DD_FEATURE_FLAGS_ENABLED', false)
    }

    if (this.url ||
        os.type() !== 'Windows_NT' &&
        !trackedConfigOrigins.has('hostname') &&
        !trackedConfigOrigins.has('port') &&
        fs.existsSync('/var/run/datadog/apm.socket')) {
      setAndTrack(this, 'url', new URL(this.url || 'unix:///var/run/datadog/apm.socket'))
    } else {
      setAndTrack(this, 'url', new URL(format({ protocol: 'http:', hostname: this.hostname, port: this.port })))
    }

    if (this.isCiVisibility) {
      setAndTrack(this, 'isServiceUserProvided', trackedConfigOrigins.has('service'))
      this.tags[ORIGIN_KEY] = 'ciapp-test'
    }
    // Compute OTLP logs and metrics URLs to send payloads to the active Datadog Agent
    const agentHostname = this.hostname || /** @type {URL} */ (this.url).hostname

    if (!trackedConfigOrigins.has('dogstatsd.hostname')) {
      setAndTrack(this, 'dogstatsd.hostname', agentHostname)
    }
    if (this.DD_METRICS_OTEL_ENABLED &&
        trackedConfigOrigins.has('OTEL_METRICS_EXPORTER') &&
        this.OTEL_METRICS_EXPORTER === 'none') {
      setAndTrack(this, 'DD_METRICS_OTEL_ENABLED', false)
    }
    // OTEL_SDK_DISABLED disables every OpenTelemetry signal, so unlike the other OTel settings it
    // overrides an explicit Datadog opt-in. Tracing is handled at the entry point (src/index.js),
    // where an explicit DD_TRACE_ENABLED takes precedence. That override keeps tracing only: OTLP
    // span metrics are part of the metrics signal.
    if (this.OTEL_SDK_DISABLED) {
      this.#deactivateForOtelSdkDisabled('DD_METRICS_OTEL_ENABLED')
      this.#deactivateForOtelSdkDisabled('DD_LOGS_OTEL_ENABLED')
      this.#deactivateForOtelSdkDisabled('OTEL_TRACES_SPAN_METRICS_ENABLED')
    }

    const agentlessTracingEnabled = this.DD_AGENTLESS_ENABLED ||
      isTrue(getEnvironmentVariable('_DD_APM_TRACING_AGENTLESS_ENABLED'))

    if (this.telemetry.DD_TELEMETRY_HEARTBEAT_INTERVAL) {
      setAndTrack(this, 'telemetry.DD_TELEMETRY_HEARTBEAT_INTERVAL',
        Math.floor(this.telemetry.DD_TELEMETRY_HEARTBEAT_INTERVAL * 1000))
    }

    // Allocation profiling needs a sampling hook only available on Node.js 26+.
    setAndTrack(this, 'DD_PROFILING_ALLOCATION_ENABLED', NODE_MAJOR >= 26 && this.DD_PROFILING_ALLOCATION_ENABLED)
    if (this.telemetry.DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL) {
      setAndTrack(this, 'telemetry.DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL',
        Math.floor(this.telemetry.DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL * 1000))
    }

    // Enable resource renaming when appsec is enabled and only
    // if DD_TRACE_RESOURCE_RENAMING_ENABLED is not explicitly set
    if (!trackedConfigOrigins.has('DD_TRACE_RESOURCE_RENAMING_ENABLED')) {
      setAndTrack(this, 'DD_TRACE_RESOURCE_RENAMING_ENABLED', this.appsec.DD_APPSEC_ENABLED ?? false)
    }

    // Enable the thread context writer when appsec is enabled and only
    // if DD_TRACE_OTEL_CTX_ENABLED is not explicitly set. The writer is started once
    // at init, so appsec enabled later through remote config does not start it.
    // Serverless functions and Vercel are left out: the eBPF reader cannot run there.
    if (!trackedConfigOrigins.has('DD_TRACE_OTEL_CTX_ENABLED') &&
        this.appsec.DD_APPSEC_ENABLED &&
        !IS_SERVERLESS &&
        !getServerlessPlatform().isVercel) {
      setAndTrack(this, 'DD_TRACE_OTEL_CTX_ENABLED', true)
    }

    if (!this.apmTracingEnabled) {
      setAndTrack(this, 'stats.DD_TRACE_STATS_COMPUTATION_ENABLED', false)
    } else if (!trackedConfigOrigins.has('stats.DD_TRACE_STATS_COMPUTATION_ENABLED')) {
      setAndTrack(this, 'stats.DD_TRACE_STATS_COMPUTATION_ENABLED', getIsGCPFunction() || getIsAzureFunction())
    }

    // TODO: Remove the experimental env vars as a major or deprecate the option?
    if (this.experimental?.b3) {
      if (!this.tracePropagationStyle.inject.includes('b3')) {
        this.tracePropagationStyle.inject.push('b3')
      }
      if (!this.tracePropagationStyle.extract.includes('b3')) {
        this.tracePropagationStyle.extract.push('b3')
      }
      if (!this.tracePropagationStyle.inject.includes('b3 single header')) {
        this.tracePropagationStyle.inject.push('b3 single header')
      }
      if (!this.tracePropagationStyle.extract.includes('b3 single header')) {
        this.tracePropagationStyle.extract.push('b3 single header')
      }
      setAndTrack(this, 'tracePropagationStyle.inject', this.tracePropagationStyle.inject)
      setAndTrack(this, 'tracePropagationStyle.extract', this.tracePropagationStyle.extract)
    }

    if (IS_AWS_LAMBDA && !fs.existsSync(DATADOG_MINI_AGENT_PATH)) {
      setAndTrack(this, 'flushInterval', 0)
    }

    if (!trackedConfigOrigins.has('lambda.DD_LAMBDA_FIPS_MODE') &&
        getEnvironmentVariable('AWS_REGION')?.startsWith('us-gov-')) {
      setAndTrack(this, 'lambda.DD_LAMBDA_FIPS_MODE', true)
    }

    if (!trackedConfigOrigins.has('apmTracingEnabled') &&
        trackedConfigOrigins.has('appsec.DD_EXPERIMENTAL_APPSEC_STANDALONE_ENABLED')) {
      setAndTrack(this, 'apmTracingEnabled', !this.appsec.DD_EXPERIMENTAL_APPSEC_STANDALONE_ENABLED)
    }

    if (this.cloudPayloadTagging?.request || this.cloudPayloadTagging?.response) {
      setAndTrack(this, 'cloudPayloadTagging.rules', appendRules(
        this.cloudPayloadTagging.request,
        this.cloudPayloadTagging.response
      ))
    }

    if (this.DD_INJECTION_ENABLED) {
      setAndTrack(this, 'instrumentationSource', 'ssi')
    }

    if (!trackedConfigOrigins.has('runtimeMetrics.enabled') && this.OTEL_METRICS_EXPORTER === 'none') {
      setAndTrack(this, 'runtimeMetrics.enabled', false)
    }

    if (this.DD_SPAN_SAMPLING_RULES_FILE) {
      try {
        // TODO: Should we log a warning in case this is defined next to spanSamplingRules?
        setAndTrack(this, 'spanSamplingRules', transformers.toCamelCase(JSON.parse(this.DD_SPAN_SAMPLING_RULES_FILE)))
      } catch (error) {
        log.warn('Error reading span sampling rules file %s; %o', this.DD_SPAN_SAMPLING_RULES_FILE, error)
      }
    }

    // For LLMObs, we want to auto enable it when other llmobs options are defined.
    if (!this.isCiVisibility &&
        !this.llmobs.DD_LLMOBS_ENABLED &&
        !trackedConfigOrigins.has('llmobs.DD_LLMOBS_ENABLED') &&
        (trackedConfigOrigins.has('llmobs.DD_LLMOBS_AGENTLESS_ENABLED') ||
        trackedConfigOrigins.has('llmobs.DD_LLMOBS_ML_APP') ||
        trackedConfigOrigins.has('llmobs.DD_LLMOBS_PROJECT_NAME'))) {
      setAndTrack(this, 'llmobs.DD_LLMOBS_ENABLED', true)
    }

    if (this.llmobs.DD_LLMOBS_ENABLED) {
      // LLMObs payloads use APM structured metadata, which is only supported by protocol v0.4.
      if (this.protocolVersion !== '0.4') {
        log.warn('LLM Observability requires protocol version 0.4 - overriding choice of %s', this.protocolVersion)
      }
      setAndTrack(this, 'protocolVersion', '0.4')
    }

    if (this.OTEL_RESOURCE_ATTRIBUTES) {
      for (const [key, value] of Object.entries(this.OTEL_RESOURCE_ATTRIBUTES)) {
        // Not replacing existing tags keeps the order of the tags as before.
        if (!this.tags[key]) {
          this.tags[key] = value
        }
      }
    }
    if (this.DD_TRACE_TAGS) {
      // TODO: This is a hack to keep the order of the tags as before.
      // That hack is not sufficient, since it does not handle other cases where the tags are set by the user.
      if (trackedConfigOrigins.get('tags') === 'code') {
        for (const [key, value] of Object.entries(this.DD_TRACE_TAGS)) {
          // Not replacing existing tags keeps the order of the tags as before.
          if (!this.tags[key]) {
            this.tags[key] = value
          }
        }
      } else {
        Object.assign(this.tags, this.DD_TRACE_TAGS)
      }
    }

    if (!this.#parsedDdTags) {
      this.#parsedDdTags = rfdc(this.tags)
    }

    if (!this.env && this.tags.env !== undefined) {
      setAndTrack(this, 'env', this.tags.env)
    }

    if (!this.version) {
      setAndTrack(this, 'version', this.tags.version || pkg.version)
      this.tags.version ??= pkg.version
    }

    let isServiceNameInferred = false
    if (!trackedConfigOrigins.has('service')) {
      if (this.tags.service) {
        setAndTrack(this, 'service', this.tags.service)
      } else {
        const NX_TASK_TARGET_PROJECT = getEnvironmentVariable('NX_TASK_TARGET_PROJECT')
        if (NX_TASK_TARGET_PROJECT) {
          if (DD_MAJOR >= 6 || this.DD_ENABLE_NX_SERVICE_NAME) {
            setAndTrack(this, 'service', normalizeService(NX_TASK_TARGET_PROJECT) || 'node')
            isServiceNameInferred = true
          } else if (DD_MAJOR < 6) {
            log.warn(
              // eslint-disable-next-line eslint-rules/eslint-log-printf-style
              'NX_TASK_TARGET_PROJECT is set but no service name was configured. In v6, NX_TASK_TARGET_PROJECT will ' +
              'be used as the default service name. Set DD_ENABLE_NX_SERVICE_NAME=true to opt-in to this behavior ' +
              'now, or set a service name explicitly.'
            )
          }
        }
      }

      if (!this.service) {
        const serverlessName = IS_SERVERLESS
          ? (
              getEnvironmentVariable('AWS_LAMBDA_FUNCTION_NAME') ||
              getEnvironmentVariable('FUNCTION_NAME') || // Google Cloud Function Name set by deprecated runtimes
              getEnvironmentVariable('K_SERVICE') || // Google Cloud Function Name set by newer runtimes
              getEnvironmentVariable('WEBSITE_SITE_NAME') // set by Azure Functions
            )
          : undefined

        setAndTrack(this, 'service', normalizeService(serverlessName) || normalizeService(pkg.name) || 'node')
        this.tags.service ??= /** @type {string} */ (this.service)
        isServiceNameInferred = true
      }
    }

    // This should not be tracked.
    // TODO: Consider moving this outside of the config.
    set(this, 'isServiceNameInferred', isServiceNameInferred)

    // Add missing tags, in case they are defined otherwise.
    if (this.service) {
      this.tags.service = this.service
    }
    if (this.env) {
      this.tags.env = this.env
    }
    if (this.version) {
      this.tags.version = this.version
    }
    this.tags['runtime-id'] = getRuntimeId()
    const platformTags = getServerlessPlatformTags()
    if (platformTags) {
      for (let i = 0; i < platformTags.length; i += 2) {
        this.tags[platformTags[i]] ??= platformTags[i + 1]
      }
    }

    if (IS_SERVERLESS) {
      setAndTrack(this, 'telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED', false)
      setAndTrack(this, 'DD_CRASHTRACKING_ENABLED', false)
      setAndTrack(this, 'remoteConfig.DD_REMOTE_CONFIGURATION_ENABLED', false)
    }

    if (this.isCiVisibility) {
      // Test Optimization reports its metrics through instrumentation telemetry, not DogStatsD.
      set(this, 'dogstatsd', undefined)
      setAndTrack(this, 'runtimeMetrics.enabled', false)
    }

    const isTestOptimizationWorker = this.isCiVisibility &&
      TEST_OPTIMIZATION_WORKER_EXPORTERS.has(this.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER)
    if (isTestOptimizationWorker) {
      setAndTrack(this, 'telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED', false)
    }

    if (this.DD_AGENTLESS_ENABLED) {
      if (!trackedConfigOrigins.has('DD_AGENTLESS_LOG_SUBMISSION_ENABLED') && !this.DD_LOGS_OTEL_ENABLED) {
        setAndTrack(this, 'DD_AGENTLESS_LOG_SUBMISSION_ENABLED', true)
      }
      setAndTrack(this, 'testOptimization.DD_CIVISIBILITY_AGENTLESS_ENABLED', true)
      setAndTrack(this, 'llmobs.DD_LLMOBS_AGENTLESS_ENABLED', true)
      setAndTrack(this, 'featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE', 'agentless')
      if (this.DD_API_KEY === undefined) {
        setAndTrack(this, 'dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED', false)
      }
      setAndTrack(this, 'runtimeMetrics.enabled', false)
      setAndTrack(this, 'dsmEnabled', false)
      // Without an agent, there's no agent destination for pprof profiles. With OTLP, the agent destination stands
      // for the OTLP profiles endpoint, which agentless mode has.
      if (this.OTEL_PROFILES_EXPORTER !== 'otlp') {
        const profilingExporters = this.DD_PROFILING_EXPORTERS.filter(exporter => exporter !== 'agent')
        setAndTrack(this, 'DD_PROFILING_EXPORTERS', profilingExporters)
      }
    }

    if (this.OTEL_PROFILES_EXPORTER === 'none' && !trackedConfigOrigins.has('profiling.DD_PROFILING_ENABLED')) {
      setAndTrack(this, 'profiling.DD_PROFILING_ENABLED', 'false')
    }
    // OTLP profiles are an OpenTelemetry signal too: like the others, OTEL_SDK_DISABLED disables them, even over an
    // explicit Datadog opt-in. With OTLP export, that disables profiling.
    if (this.OTEL_SDK_DISABLED && this.OTEL_PROFILES_EXPORTER === 'otlp') {
      this.#deactivate(
        'profiling.DD_PROFILING_ENABLED',
        'Profiling is disabled, because OTEL_SDK_DISABLED=true disables the OpenTelemetry SDK, which exports ' +
          'profiles with OTEL_PROFILES_EXPORTER=otlp.',
        'false'
      )
    }

    // Without a destination, the profiler would collect profiles only to discard them, whichever their format
    if (this.DD_PROFILING_EXPORTERS.length === 0) {
      this.#deactivate(
        'profiling.DD_PROFILING_ENABLED',
        this.DD_AGENTLESS_ENABLED && this.OTEL_PROFILES_EXPORTER !== 'otlp'
          ? 'Profiling is disabled, because agentless mode has no agent to send profiles to, and ' +
            'DD_PROFILING_EXPORTERS lists no other destination.'
          : 'Profiling is disabled, because DD_PROFILING_EXPORTERS lists no destination for profiles.',
        'false'
      )
    }

    if (this.DD_AGENTLESS_LOG_SUBMISSION_ENABLED && this.DD_LOGS_OTEL_ENABLED) {
      setAndTrack(this, 'DD_LOGS_OTEL_ENABLED', false)
    }

    if (agentlessTracingEnabled && !this.isCiVisibility) {
      setAndTrack(this, 'tracing.DD_TRACE_EXPERIMENTAL_EXPORTER', 'agentless')
      // Disable client-side stats computation
      setAndTrack(this, 'stats.DD_TRACE_STATS_COMPUTATION_ENABLED', false)
      // Enable hostname reporting
      setAndTrack(this, 'reportHostname', true)
      // Agentless intake only accepts 64-bit trace IDs; disable 128-bit generation
      if (!trackedConfigOrigins.has('traceId128BitGenerationEnabled')) {
        setAndTrack(this, 'traceId128BitGenerationEnabled', false)
      }
    }

    if (this.DD_LOGS_OTEL_ENABLED || this.DD_METRICS_OTEL_ENABLED) {
      try {
        require('@opentelemetry/api')
      } catch {
        this.#deactivate('DD_LOGS_OTEL_ENABLED', 'DD_LOGS_OTEL_ENABLED requires the @opentelemetry/api package.')
        this.#deactivate('DD_METRICS_OTEL_ENABLED', 'DD_METRICS_OTEL_ENABLED requires the @opentelemetry/api package.')
      }
    }
    if (this.DD_LOGS_OTEL_ENABLED) {
      try {
        require('@opentelemetry/api-logs')
      } catch {
        this.#deactivate('DD_LOGS_OTEL_ENABLED', 'DD_LOGS_OTEL_ENABLED requires the @opentelemetry/api-logs package.')
      }
    }

    // Disable log injection when OTEL logs are enabled
    // OTEL logs and DD log injection are mutually exclusive
    if (this.DD_LOGS_OTEL_ENABLED) {
      setAndTrack(this, 'logInjection', false)
    }

    // OTEL_PROPAGATORS is not an alias, as its values differ: an empty value is unset and `none` disables
    // propagation on its own. A set DD_TRACE_PROPAGATION_STYLE takes precedence, even when its value is invalid
    // and its own default applies. Runs before the fallbacks so the inject and extract styles inherit it.
    if (trackedConfigOrigins.has('OTEL_PROPAGATORS') &&
      getConfiguredEnvName('DD_TRACE_PROPAGATION_STYLE') === undefined) {
      setAndTrack(this, 'DD_TRACE_PROPAGATION_STYLE', this.OTEL_PROPAGATORS)
    }

    // Apply all fallbacks to the calculated config.
    for (const [configName, alias] of fallbackConfigurations) {
      if (!trackedConfigOrigins.has(configName) && trackedConfigOrigins.has(alias)) {
        setAndTrack(this, configName, this[alias])
      }
    }

    if (this.DD_TRACE_OTEL_SEMANTICS_ENABLED) {
      let warning

      if (this.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER === exporters.ELECTRON) {
        warning = 'DD_TRACE_EXPERIMENTAL_EXPORTER=electron is incompatible with DD_TRACE_OTEL_SEMANTICS_ENABLED. ' +
          'DD_TRACE_OTEL_SEMANTICS_ENABLED deactivated'
      } else if (this.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER === exporters.AGENTLESS) {
        warning = 'Agentless tracing is incompatible with DD_TRACE_OTEL_SEMANTICS_ENABLED. ' +
          'DD_TRACE_OTEL_SEMANTICS_ENABLED deactivated'
      } else if (this.isCiVisibility) {
        warning = 'Test Optimization is incompatible with DD_TRACE_OTEL_SEMANTICS_ENABLED. ' +
          'Deactivating DD_TRACE_OTEL_SEMANTICS_ENABLED'
      } else if (this.OTEL_TRACES_EXPORTER === 'none') {
        warning = 'DD_TRACE_OTEL_SEMANTICS_ENABLED is deactivated due to OTEL_TRACES_EXPORTER set to "none"'
      }

      if (warning) {
        log.warn(warning)
        setAndTrack(this, 'DD_TRACE_OTEL_SEMANTICS_ENABLED', false)
      } else {
        setAndTrack(this, 'OTEL_TRACES_EXPORTER', 'otlp')
      }
    }

    if (this.OTEL_TRACES_EXPORTER === 'otlp' && trackedConfigOrigins.has('protocolVersion')) {
      log.warn('DD_TRACE_AGENT_PROTOCOL_VERSION is set, disabling OTLP traces export')
      setAndTrack(this, 'OTEL_TRACES_EXPORTER', 'none')
      if (this.DD_TRACE_OTEL_SEMANTICS_ENABLED) {
        setAndTrack(this, 'DD_TRACE_OTEL_SEMANTICS_ENABLED', false)
      }
    }

    if (this.DD_TRACE_OTEL_SEMANTICS_ENABLED) {
      if (this.spanAttributeSchema !== 'v0') {
        log.warn('DD_TRACE_OTEL_SEMANTICS_ENABLED requires DD_TRACE_SPAN_ATTRIBUTE_SCHEMA to be "v0". Resetting')
      }
      if (this.spanComputePeerService) {
        log.warn(
          'DD_TRACE_OTEL_SEMANTICS_ENABLED requires DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED to be false. Resetting'
        )
      }
      setAndTrack(this, 'spanAttributeSchema', 'v0')
      setAndTrack(this, 'spanComputePeerService', false)
    } else if (!trackedConfigOrigins.has('spanComputePeerService') && this.spanAttributeSchema !== 'v0') {
      setAndTrack(this, 'spanComputePeerService', true)
    }

    // An explicit OTel sampler also applies to native trace exporters.
    if (!trackedConfigOrigins.has('sampleRate') &&
        (trackedConfigOrigins.has('OTEL_TRACES_SAMPLER') || usesOtlpTraceExporter(this))) {
      setAndTrack(this, 'sampleRate',
        getFromOtelSamplerMap(this.OTEL_TRACES_SAMPLER, this.OTEL_TRACES_SAMPLER_ARG))
    }

    // All sampler options are tracked as individual values. No need to track the sampler object as a whole.
    this.sampler = {
      rules: this.samplingRules,
      rateLimit: this.rateLimit,
      sampleRate: this.sampleRate,
      spanSamplingRules: this.spanSamplingRules,
    }

    if (agentlessTracingEnabled && !this.isCiVisibility) {
      // Disable rate limiting - server-side sampling will be used
      setAndTrack(this, 'sampler.rateLimit', -1)
      // Clear sampling rules - server-side sampling handles this
      setAndTrack(this, 'sampler.rules', [])
    }

    // TODO: This could likely be moved to the base class and allow easier GRPC handling
    // Default OTLP endpoints follow the configured agent host so users who point DD at a custom
    // agent (DD_AGENT_HOST / DD_TRACE_AGENT_URL) also reach OTLP on that host. In agentless mode
    // there is no agent to relay through, so OTLP goes straight to the per-site intake instead.
    const otlpAgentlessOrigin = agentlessTracingEnabled && !this.OTEL_EXPORTER_OTLP_ENDPOINT
      ? createSiteUrl(this.site, 'otlp')?.origin
      : undefined
    const defaultOtlpBase = otlpAgentlessOrigin ??
      this.OTEL_EXPORTER_OTLP_ENDPOINT?.replace(/\/$/, '') ?? `http://${agentHostname}:4318`

    const assignOtlpHeaderApiKey = (configName) => {
      if (otlpAgentlessOrigin) {
        this[configName] ??= { ...this.OTEL_EXPORTER_OTLP_HEADERS }
        this[configName]['dd-api-key'] = this.DD_API_KEY
        setAndTrack(this, configName, this[configName])
      }
    }

    if (!this.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT) {
      setAndTrack(this, 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', `${defaultOtlpBase}/v1/logs`)
      assignOtlpHeaderApiKey('OTEL_EXPORTER_OTLP_LOGS_HEADERS')
    }
    if (!this.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT) {
      setAndTrack(this, 'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT', `${defaultOtlpBase}/v1/metrics`)
      assignOtlpHeaderApiKey('OTEL_EXPORTER_OTLP_METRICS_HEADERS')
    }
    if (!this.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) {
      setAndTrack(this, 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', `${defaultOtlpBase}/v1/traces`)
      assignOtlpHeaderApiKey('OTEL_EXPORTER_OTLP_TRACES_HEADERS')
    }
    if (this.OTEL_PROFILES_EXPORTER === 'otlp' && !this.OTEL_EXPORTER_OTLP_PROFILES_ENDPOINT) {
      // The OTLP specification's path for the profiles signal while it is in development
      setAndTrack(this, 'OTEL_EXPORTER_OTLP_PROFILES_ENDPOINT', `${defaultOtlpBase}/v1development/profiles`)
      assignOtlpHeaderApiKey('OTEL_EXPORTER_OTLP_PROFILES_HEADERS')
    }

    setAndTrack(this, 'OTEL_TRACES_SPAN_METRICS_ENABLED', this.OTEL_TRACES_SPAN_METRICS_ENABLED ?? false)

    if (usesOtlpTraceExporter(this) || this.OTEL_TRACES_SPAN_METRICS_ENABLED) {
      setAndTrack(this, 'stats.DD_TRACE_STATS_COMPUTATION_ENABLED', this.OTEL_TRACES_SPAN_METRICS_ENABLED)
    }

    const flushInterval = getValueFromEnvSources('_DD_TRACE_METRICS_OTEL_FLUSH_INTERVAL')
    setAndTrack(this, '_DD_TRACE_METRICS_OTEL_FLUSH_INTERVAL', flushInterval)

    if (process.platform === 'win32') {
      // OOM monitoring does not work properly on Windows, so it will be disabled.
      deactivateIfEnabledAndWarnOnWindows(this, 'DD_PROFILING_EXPERIMENTAL_OOM_MONITORING_ENABLED')
      // Profiler sampling contexts are not available on Windows, so features
      // depending on those (code hotspots and endpoint collection) need to be disabled on Windows.
      deactivateIfEnabledAndWarnOnWindows(this, 'DD_PROFILING_CODEHOTSPOTS_ENABLED')
      deactivateIfEnabledAndWarnOnWindows(this, 'DD_PROFILING_ENDPOINT_COLLECTION_ENABLED')
      deactivateIfEnabledAndWarnOnWindows(this, 'DD_PROFILING_CPU_ENABLED')
      deactivateIfEnabledAndWarnOnWindows(this, 'DD_PROFILING_TIMELINE_ENABLED')
      deactivateIfEnabledAndWarnOnWindows(this, 'DD_PROFILING_ASYNC_CONTEXT_FRAME_ENABLED')
    }

    const unsupportedRuntime = getUnsupportedRuntime()
    if (unsupportedRuntime !== undefined) {
      if (unsupportedRuntime === 'Bun') {
        this.#deactivate(
          'runtimeMetrics.native',
          'Native runtime metrics are disabled, because they do not work on Bun.'
        )
        this.#deactivate(
          'DD_PROFILING_HEAP_ENABLED',
          'Heap profiling is disabled, because it does not work on Bun.'
        )
        // An unset heap flag inherits the legacy profiler list, which includes space by default.
        if (this.DD_PROFILING_HEAP_ENABLED === undefined && this.DD_PROFILING_PROFILERS.includes('space')) {
          setAndTrack(this, 'DD_PROFILING_HEAP_ENABLED', false)
        }
        this.#deactivate(
          'iast.DD_IAST_ENABLED',
          'IAST is disabled, because it does not work on Bun.'
        )
      }
      this.#deactivate(
        'dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED',
        `Live Debugger/Dynamic Instrumentation is disabled, because it is not supported on ${unsupportedRuntime}.`
      )
      this.#deactivate(
        'testOptimization.DD_TEST_FAILED_TEST_REPLAY_ENABLED',
        'Failed Test Replay is disabled, ' +
          `because Live Debugger/Dynamic Instrumentation is not supported on ${unsupportedRuntime}.`
      )
    }

    // Single tags update is tracked as a calculated value.
    setAndTrack(this, 'tags', this.tags)

    telemetry.updateConfig([...configWithOrigin.values()], this)
  }

  /**
   * @param {'DD_METRICS_OTEL_ENABLED' | 'DD_LOGS_OTEL_ENABLED' | 'OTEL_TRACES_SPAN_METRICS_ENABLED'} name
   */
  #deactivateForOtelSdkDisabled (name) {
    this.#deactivate(name, `${name} is disabled, because OTEL_SDK_DISABLED=true disables the OpenTelemetry SDK.`)
  }

  /**
   * Deactivates an option. Only explains why once, and only when the option was explicitly set: defaults such as
   * Failed Test Replay need no explanation, and recalculating the config must not repeat it.
   *
   * @param {ConfigPath} name
   * @param {string} reason
   * @param {false | 'false'} [value] - The option's value when it's off: false, or 'false' for string options
   */
  #deactivate (name, reason, value = false) {
    const current = get(this, name)
    if (!current || current === value) return

    if (this.startupLogs && trackedConfigOrigins.has(name) && !this.#explainedDeactivations.has(name)) {
      this.#explainedDeactivations.add(name)
      // `log.warn` only prints with debug logging enabled, so write the diagnostic like the startup logs do
      warn(`DATADOG TRACER DIAGNOSTIC - ${reason}`)
    }
    setAndTrack(this, name, value)
  }
}

/**
 * @param {Config} config
 * @param {ConfigKey} envVar
 */
function deactivateIfEnabledAndWarnOnWindows (config, envVar) {
  if (config[envVar]) {
    const source = trackedConfigOrigins.get(envVar)
    setAndTrack(config, envVar, false)
    // TODO: Should we log even for default values?
    if (source) {
      log.warn('%s is not supported on Windows. Deactivating. (source: %s)', envVar, source)
    }
  }
}

function increaseCounter (event, ddVar, otelVar) {
  const tags = []
  if (ddVar) {
    tags.push(`config_datadog:${ddVar.toLowerCase()}`)
  }
  tags.push(`config_opentelemetry:${otelVar.toLowerCase()}`)
  tracerMetrics.count(event, tags).inc()
}

function getFromOtelSamplerMap (otelTracesSampler, otelTracesSamplerArg) {
  const NON_PARENTBASED_TO_PARENTBASED = {
    always_on: 'parentbased_always_on',
    always_off: 'parentbased_always_off',
    traceidratio: 'parentbased_traceidratio',
  }
  const OTEL_TRACES_SAMPLER_MAPPING = {
    parentbased_always_on: 1,
    parentbased_always_off: 0,
  }

  const parentBasedEquivalent = NON_PARENTBASED_TO_PARENTBASED[otelTracesSampler]
  if (parentBasedEquivalent) {
    log.info(
      'OTEL_TRACES_SAMPLER=%s does not respect upstream sampling decisions; using parent-based equivalent %s instead',
      otelTracesSampler, parentBasedEquivalent
    )
    otelTracesSampler = parentBasedEquivalent
  }

  const result = OTEL_TRACES_SAMPLER_MAPPING[otelTracesSampler] ?? otelTracesSamplerArg
  if (result === undefined) {
    increaseCounter('otel.env.invalid', 'DD_TRACE_SAMPLE_RATE', 'OTEL_TRACES_SAMPLER')
  }
  return result
}

function warnWrongOtelSettings () {
  // This mostly works for non-aliased environment variables only.
  // TODO: Adjust this to work across all sources.
  // eslint-disable-next-line eslint-rules/eslint-process-env
  const envs = process.env
  // Each OpenTelemetry variable lists its Datadog equivalents, then the config path tracking its value when it
  // differs from the variable name. The first equivalent tags `otel.env.invalid`.
  for (const [otelEnvVar, ddEnvVars, key = otelEnvVar] of /** @type {Array<[string, string[], string?]>} */ ([
    // eslint-disable-next-line eslint-rules/eslint-env-aliases
    ['OTEL_LOG_LEVEL', ['DD_TRACE_LOG_LEVEL'], 'logLevel'],
    ['OTEL_PROPAGATORS', ['DD_TRACE_PROPAGATION_STYLE']],
    // eslint-disable-next-line eslint-rules/eslint-env-aliases
    ['OTEL_SERVICE_NAME', ['DD_SERVICE'], 'service'],
    ['OTEL_TRACES_SAMPLER', ['DD_TRACE_SAMPLE_RATE']],
    ['OTEL_TRACES_SAMPLER_ARG', ['DD_TRACE_SAMPLE_RATE']],
    ['OTEL_TRACES_EXPORTER', ['DD_TRACE_ENABLED']],
    ['OTEL_METRICS_EXPORTER', ['DD_RUNTIME_METRICS_ENABLED']],
    ['OTEL_RESOURCE_ATTRIBUTES', ['DD_TAGS']],
    // OTEL_SDK_DISABLED maps to DD_TRACE_ENABLED and also gates the DD_TRACE_OTEL_ENABLED provider hook.
    // DD_TRACE_OTEL_ENABLED comes first to keep the established `otel.env.invalid` tag.
    ['OTEL_SDK_DISABLED', ['DD_TRACE_OTEL_ENABLED', 'DD_TRACE_ENABLED']],
    ['OTEL_LOGS_EXPORTER', []],
  ])) {
    if (!envs[otelEnvVar]) continue

    const otelSource = trackedConfigOrigins.get(/** @type {ConfigPath} */ (key))
    for (const ddEnvVar of ddEnvVars) {
      if (envs[ddEnvVar]) {
        log.warn('Conflicting %s and %s environment variables are set for %s', ddEnvVar, otelEnvVar, otelSource)
        increaseCounter('otel.env.hiding', ddEnvVar, otelEnvVar)
      }
    }
    // An invalid value is one mistake, however many Datadog equivalents the variable has.
    if (!otelSource) {
      increaseCounter('otel.env.invalid', ddEnvVars[0], otelEnvVar)
    }
  }
}

/**
 * @param {TracerOptions} [options]
 */
function getConfig (options) {
  if (!configInstance) {
    configInstance = new Config(options)
  }
  return configInstance
}

/**
 * Regenerates the runtime ID.
 *
 * Used for Lambda MicroVM `/run` lifecycle hooks, giving each clone a distinct runtime identity.
 *
 * @param {import('./config-base')} config
 */
function refreshRuntimeId (config) {
  runtimeId = uuid()
  config.tags['runtime-id'] = runtimeId
}
