'use strict'
const fs = require('node:fs')
const os = require('node:os')
const { URL, format } = require('node:url')

const { channel } = require('dc-polyfill')

const exporters = require('../../../../ext/exporters')
const createRfdc = require('../../../../vendor/dist/rfdc')
const uuid = require('../../../../vendor/dist/crypto-randomuuid') // we need to keep the old uuid dep because of cypress
const set = require('../../../datadog-core/src/utils/src/set')
const { NODE_MAJOR } = require('../../../../version')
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
  getStableConfig,
  getStartupEnvironment,
  getValueFromEnvSources,
} = require('./helper')
const {
  defaults,
  fallbackConfigurations,
  getConfiguration,
  getTransformer,
  optionsTable,
  configWithOrigin,
  parseErrors,
  reportConfiguration,
  generateTelemetry,
  warnInvalidValue,
} = require('./defaults')
const { normalizeService } = require('./normalize-service')
const { hostOptionTypes, transformers } = require('./parsers')
const {
  decodeValue,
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
    setAndTrack(config, name, entry.value, entry.source, entry.configId)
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
 * @param {TelemetrySource} [source]
 * @param {string} [configId]
 */
function setAndTrack (config, name, value, source = 'calculated', configId) {
  if (applySetting(config, name, value, source, configId)) {
    generateTelemetry(value, source, name, configId)
  }
}

/**
 * @param {Config} config
 * @template {ConfigPath} TPath
 * @param {TPath} name
 * @param {import('./config-types').ConfigPathValue<TPath>} value
 * @param {TelemetrySource} source
 * @param {string} [configId]
 */
function applySetting (config, name, value, source, configId) {
  // envs can not be undefined
  if (value == null) {
    // TODO: This works as before while ignoring undefined programmatic options is not ideal.
    if (source !== 'default') {
      return false
    }
  } else if (source === 'calculated' || source === 'remote_config') {
    if (source === 'calculated' && value === get(config, name)) {
      return false
    }
    changeTracker[source].add(name)
  } else {
    // Host-only options can hold cyclic references, such as a winston Logger.
    const setting = getConfiguration(name)
    const copy = typeof value === 'object' && value !== null && setting && !setting.programmatic_only
      ? rfdc(value)
      : value
    changeTracker.baseValuesByPath[name] = { value: copy, source, configId }
  }
  set(config, name, value)

  if (source === 'default') {
    trackedConfigOrigins.delete(name)
  } else {
    trackedConfigOrigins.set(name, source)
  }
  return true
}

/**
 * @param {string} name
 * @param {unknown} value
 * @param {import('./startup').CoreOrigin} origin
 * @param {boolean} [_opaque]
 * @param {string} [inputName]
 */
function transformEnvironment (name, value, origin, _opaque, inputName) {
  const transform = getTransformer(name)
  return transform?.(value, inputName ?? name, origin)
}

/**
 * @param {string} kind
 * @param {unknown} value
 * @returns {import('./startup').StartEntry['value'] | undefined}
 */
function encodePortableOption (kind, value) {
  const numeric = kind === 'decimal' || kind === 'int'
  if (!numeric && kind !== 'boolean' && kind !== 'string') {
    return
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return value
  }
  if (typeof value !== 'number' || Number.isNaN(value)) {
    return null
  }
  if (!Number.isFinite(value)) {
    return numeric ? String(value) : null
  }
  // JSON.stringify writes -0 as 0. The core accepts its numeric spelling.
  return numeric && Object.is(value, -0) ? '-0' : value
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

/** @typedef {{ setting: string, kind: string, name: string, value: unknown }} StartupOption */

/**
 * @param {object} options
 * @param {{ hostValues: StartupOption[], originalOptions: Map<string, unknown> }} host
 * @param {string} [root]
 * @returns {Generator<import('./startup').StartEntry[], void, unknown>}
 * @yields {import('./startup').StartEntry[]} Options already read from the same object.
 */
function * walkStartupOptions (options, host, root = '') {
  /** @type {import('./startup').StartEntry[]} */
  let batch = []
  for (const [name, value] of Object.entries(options)) {
    const fullName = root ? `${root}.${name}` : name
    const route = optionsTable[fullName]
    const setting = route?.setting
    // Resolve earlier options before nested accessors or unknown-option warnings can run.
    if (batch.length && (route?.children || !setting)) {
      yield batch
      batch = []
    }
    if (route?.children) {
      if (hasNestedOptions(route.children, value)) {
        yield * walkStartupOptions(value, host, fullName)
        continue
      }
      if (!route.setting && fullName === 'tracePropagationStyle') {
        yield * walkStartupOptions({ inject: value, extract: value }, host, fullName)
        continue
      }
    }
    if (!setting) {
      log.warn('Unknown option %s with value %o', fullName, value)
    } else if (value !== undefined) {
      const kind = getConfiguration(setting).kind
      host.originalOptions.set(fullName, value)
      const encoded = encodePortableOption(kind, value)
      batch.push({
        name: fullName,
        value: encoded === undefined
          ? { kind: 'host', value: host.hostValues.push({ setting, kind, name: fullName, value }) - 1 }
          : encoded,
      })
      // Reporting host or invalid inputs can read user objects before the next transform.
      if (encoded == null) {
        yield batch
        batch = []
      }
    }
  }
  if (batch.length) yield batch
}

/**
 * @param {StartupOption} option
 * @param {import('./startup').CoreOrigin} origin
 */
function transformProgrammaticOption ({ setting, kind, name, value }, origin) {
  const type = kind === 'host'
    ? ({ lookup: 'FUNCTION', logger: 'MAP', 'featureFlags.flagSelection': 'PASSTHROUGH' })[setting]
    : kind.toUpperCase()
  const coerced = hostOptionTypes[type]?.(value)
  if (coerced === undefined && value !== undefined) {
    warnInvalidValue(value, name, origin, `Invalid ${type} input`)
  }
  const transform = setting === 'logger' ? transformers.logger : getTransformer(setting)
  return coerced !== undefined && transform ? transform(coerced, name, origin) : coerced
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

    const stable = getStableConfig()

    // Configure the logger first so it can be used to warn about other configs
    // TODO: Implement auto buffering of inside of log module before first
    // configure call. That way the logger is always available and the
    // application doesn't need to configure it first and the configuration
    // happens inside of config instead of inside of log module. If the logger
    // is not deactivated, the buffered logs would be discarded. That way stable
    // config warnings can also be logged directly and do not need special
    // handling.
    this.debug = log.configure(options)

    // Process stable config warnings, if any
    if (stable) {
      for (const warning of stable.warnings) log.warn(warning)
    }

    this.#applyDefaults()
    this.#applyInitialConfig(options, stable !== undefined)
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
   * @param {boolean} includeStable
   */
  #applyInitialConfig (options, includeStable) {
    const observed = options !== emptyOptions ||
      warnChannel.hasSubscribers || errorChannel.hasSubscribers || errorRecordChannel.hasSubscribers
    /** @type {StartupOption[]} */
    const hostValues = []
    /** @type {Map<string, unknown>} */
    const originalOptions = new Map()
    const host = { hostValues, originalOptions }
    const optionInputs = (function * () {
      const { experimental, ...rest } = options
      if (experimental) {
        // @ts-expect-error - Difficult to type this correctly.
        yield * walkStartupOptions(experimental, host, 'experimental')
      }
      yield * walkStartupOptions(rest, host)
    })()

    /** @type {import('./startup').StartupObserver | undefined} */
    const observe = observed
      ? ({ phase }) => {
          if (phase === 'environment') {
            return { environment: getStartupEnvironment() }
          }
          if (phase === 'diagnostics') {
            return
          }
          const batch = optionInputs.next()
          return batch.done ? { options: [] } : { options: batch.value, more: true }
        }
      : undefined
    const snapshot = resolveInitialConfig({
      environment: observed ? undefined : getStartupEnvironment(),
      includeStable,
      ...host,
      report: reportConfiguration,
      observe,
    }, (name, value, origin, opaque, inputName) => {
      if (origin === 'code' && opaque) {
        const option = /** @type {StartupOption} */ (value)
        return transformProgrammaticOption(option, origin)
      }
      if (origin === 'code' && typeof value === 'string') {
        const original = originalOptions.get(inputName ?? name)
        if (typeof original === 'string' && /[\uD800-\uDFFF]/u.test(original)) {
          value = original
        }
      }
      return transformEnvironment(name, value, origin, opaque, inputName)
    }, log)

    if (snapshot) {
      this.#applyStartupSnapshot(snapshot, originalOptions)
    }
  }

  /**
   * @param {import('./startup').StartupSnapshot} snapshot
   * @param {Map<string, unknown>} [originalOptions]
   */
  #applyStartupSnapshot (snapshot, originalOptions) {
    const { settings, hostValues } = snapshot
    for (const { name, property, resolved } of settings) {
      if (!resolved) continue
      const { origin, value: encoded, input_name: inputName, config_id: configId } = resolved
      const original = origin === 'code' ? originalOptions?.get(inputName ?? name) : undefined
      let value = decodeValue(encoded, hostValues)
      if (encoded.kind === 'string' && typeof original === 'string' && /[\uD800-\uDFFF]/u.test(original)) {
        const transform = getTransformer(name)
        value = transform ? transform(original, inputName ?? name, origin) : original
      }
      applySetting(this, /** @type {ConfigPath} */ (property), value, origin, configId)
    }
  }

  /**
   * Set the configuration with SDK_CONFIGURATION remote config settings.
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
      const entries = []
      for (const [name, value] of Object.entries(options)) {
        if (typeof value === 'string') {
          entries.push({ name, value })
        }
      }
      const snapshot = resolveStartup(
        [{ origin: 'remote_config', entries }], transformEnvironment, log, reportConfiguration
      )
      if (snapshot) {
        this.#applyStartupSnapshot(snapshot)
      }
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
          if (defaults.DD_ENABLE_NX_SERVICE_NAME || this.DD_ENABLE_NX_SERVICE_NAME) {
            setAndTrack(this, 'service', normalizeService(NX_TASK_TARGET_PROJECT) || 'node')
            isServiceNameInferred = true
          } else {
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
