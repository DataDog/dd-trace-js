'use strict'

const { join } = require('node:path')
const { deprecate, format } = require('node:util')

const directory = typeof __dirname === 'undefined' ? undefined : __dirname

/**
 * @typedef {'env_var' | 'local_stable_config' | 'fleet_stable_config' | 'code' | 'remote_config'} StartOrigin
 * @typedef {StartOrigin | 'default'} CoreOrigin
 * @typedef {{ name: string, value: string | boolean | number | null | WireValue, config_id?: string }} StartEntry
 * @typedef {{ origin: StartOrigin, entries: StartEntry[] }} StartLayer
 * @typedef {{ kind: 'boolean', value: boolean } | { kind: 'number', value: number | 'Infinity' | '-Infinity' }
 * | { kind: 'string' | 'json', value: string } | { kind: 'host', value: number }
 * | { kind: 'array', value: WireValue[] } | { kind: 'map', value: Record<string, string> }} WireValue
 * @typedef {{ name: string, input_name?: string, origin: CoreOrigin, config_id?: string, input: string | WireValue,
 *   parsed?: WireValue, value: WireValue | null }} SourceEvent
 * @typedef {{ name: string, origin: CoreOrigin, message: string, value?: string | WireValue,
 *   original_option?: boolean }} ConfigurationWarning
 * @typedef {{ name: string, property: string, resolved: { origin: CoreOrigin, value: WireValue, input_name?: string,
 *   config_id?: string } | null }} Setting
 * @typedef {{ name: string, origin: CoreOrigin, config_id?: string, input_name?: string,
 *   value?: string | number | boolean | WireValue, host?: SourceEvent }}
 *   ConfigurationRecord
 * @typedef {{ warnings?: ConfigurationWarning[], telemetry?: ConfigurationRecord[], diagnostics?: object[] }}
 *   ConfigurationReport
 * @typedef {ConfigurationReport & { status: 'complete', settings: Setting[] }} Snapshot
 * @typedef {{ status: 'pending',
 *   requests: { slot: number, key: string, input_name?: string, origin: CoreOrigin, value: WireValue }[] }} Pending
 * @typedef {(Snapshot | Pending | StableReply | CompiledSchema | RawLookup | EnvironmentReply
 *   | { status: 'manifest_missing' }) & { deprecations?: DeprecationWarning[] }} Reply
 * @typedef {{ status: 'error', message: string }} Failure
 * @typedef {{ status: 'stable_config_ready', names: string[], warnings: string[] }} StableReply
 * @typedef {{ names: Set<string>, warnings: string[] }} StableConfigInfo
 * @typedef {{ status: 'raw_lookup', name?: string, value?: string }} RawLookup
 * @typedef {{ status: 'environment', entries: Record<string, number> }} EnvironmentReply
 * @typedef {{ code: string, message: string }} DeprecationWarning
 * @typedef {{ property: string, kind: string, transform?: string, default?: WireValue | null,
 *   aliases?: string[], sensitive: boolean,
 *   programmatic_only: boolean }} CatalogSetting
 * @typedef {{ setting?: string, children?: string[] }} CatalogOption
 * @typedef {{
 *   settings: Record<string, CatalogSetting>,
 *   properties: Record<string, string>,
 *   options: Record<string, CatalogOption>,
 *   env_aliases: Record<string, string>,
 *   fallbacks: Record<string, string>,
 *   deprecations: Record<string, string | boolean>,
 * }} Catalog
 * @typedef {{ status: 'schema', catalog: Catalog }} CompiledSchema
 * @typedef {Snapshot & { hostValues: unknown[] }} StartupSnapshot
 * @typedef {(name: string, value: unknown, origin: CoreOrigin, opaque: boolean, inputName?: string) => unknown}
 *   HostTransformer
 * @typedef {{ debug: (message: string, detail: string) => void, warn?: (message: string) => void }} StartupLogger
 * @typedef {{ hostValues?: unknown[], originalOptions?: Map<string, unknown>,
 *   report?: typeof import('./defaults').reportConfiguration }} StartupHost
 * @typedef {import('./wasm-resolver').HostCallback} HostCallback
 * @typedef {{
 *   request: (request: Buffer, host?: HostCallback) => Buffer,
 * }} NativeResolver
 * @typedef {{ resolver: NativeResolver, catalog: Catalog,
 *   stableConfig?: StableConfigInfo }} ResolverState
 */

/** @type {ResolverState | undefined} */
let layersResolver
let loadingResolver = false
let loadingStableConfig = false
const deprecations = new Map()

/** @type {StartupLogger} */
const bootstrapLog = {
  /**
   * @param {string} message
   * @param {string} detail
   */
  debug (message, detail) {
    const { debugChannel } = require('../log/channels')
    if (debugChannel.hasSubscribers) {
      debugChannel.publish(format(message, detail))
    }
  },
}

/**
 * @param {WireValue | null | undefined} encoded
 * @param {unknown[]} [hostValues]
 * @returns {unknown}
 */
function decodeValue (encoded, hostValues) {
  switch (encoded?.kind) {
    case 'number':
      return Number(encoded.value)
    case 'json':
      return JSON.parse(encoded.value)
    case 'array':
      return encoded.value.map(item => decodeValue(item, hostValues))
    case 'map': {
      const value = { ...encoded.value }
      // Assigning string values to an ordinary object ignores the __proto__ key.
      Reflect.deleteProperty(value, '__proto__')
      return value
    }
    case 'host':
      return hostValues?.[encoded.value]
    default:
      return encoded?.value
  }
}

/**
 * @param {NativeResolver} resolver
 * @param {object} body
 * @param {HostCallback} [host]
 * @returns {Reply | undefined}
 */
function request (resolver, body, host) {
  const input = Buffer.from(JSON.stringify({ version: 1, ...body }))
  const response = host === undefined ? resolver.request(input) : resolver.request(input, host)
  /** @type {Reply | Failure | null} */
  const reply = JSON.parse(response.toString())
  if (reply?.status === 'error') {
    throw new Error(reply.message)
  }
  return reply ?? undefined
}

/**
 * @param {StartupLogger} log
 */
function getResolverFactory (log) {
  // File reads in the native resolver do not pass through Node's permission checks.
  if (directory !== undefined && !('permission' in process)) {
    try {
      const { JsConfigResolver } = require(join(directory, 'config-core.node'))
      if (typeof JsConfigResolver !== 'function') {
        throw new TypeError('The native configuration binding has no resolver')
      }
      return JsConfigResolver
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') {
        log.debug('Cannot use the native configuration resolver: %s', error.message)
      }
    }
  }
  if (globalThis.WebAssembly !== undefined) return require('./wasm-resolver')
}

/**
 * @param {StartupLogger} log
 * @returns {ResolverState | undefined}
 */
function getResolver (log = bootstrapLog) {
  if (layersResolver || loadingResolver) return layersResolver
  loadingResolver = true
  try {
    const Resolver = getResolverFactory(log)
    if (!Resolver) return
    const resolver = new Resolver()
    let reply = directory === undefined
      ? undefined
      : request(resolver, {
        operation: 'load_tracer_manifest',
        manifest: { kind: 'path', value: join(directory, 'supported-configurations.json') },
      })
    if (reply === undefined || reply.status === 'manifest_missing') {
      reply = request(resolver, {
        operation: 'load_tracer_manifest',
        manifest: { kind: 'json', value: JSON.stringify(require('./supported-configurations.json')) },
      })
    }
    if (reply?.status !== 'schema') {
      throw new Error('The core returned an unexpected schema reply')
    }
    layersResolver = { resolver, catalog: reply.catalog }
    return layersResolver
  } catch (error) {
    log.debug('Cannot initialize the configuration resolver: %s', error.message)
  } finally {
    loadingResolver = false
  }
}

function getCatalog () {
  return getResolver()?.catalog
}

/**
 * @param {() => typeof process.env} readEnvironment
 */
function readStableConfig (readEnvironment) {
  if (layersResolver?.stableConfig) return layersResolver.stableConfig
  if (loadingStableConfig) return

  // The serverless module can read configuration during initialization.
  loadingStableConfig = true
  try {
    const { IS_SERVERLESS } = require('../serverless')
    if (IS_SERVERLESS) return
    let stable
    try {
      const state = getResolver()
      if (!state) return
      const reply = request(state.resolver, {
        operation: 'read_stable_config',
        platform: process.platform,
        argv: process.argv,
        environment: readEnvironment(),
        retain: true,
      }, () => {})
      if (reply?.status !== 'stable_config_ready') {
        throw new Error('The core returned an unexpected Stable Config reply')
      }
      stable = { names: new Set(reply.names), warnings: reply.warnings }
    } catch (error) {
      stable = { names: new Set(), warnings: [`Error reading Stable Config: ${error.message}`] }
    }
    if (layersResolver) layersResolver.stableConfig = stable
    return stable
  } finally {
    loadingStableConfig = false
  }
}

/**
 * @param {{ environment?: Record<string, string | undefined>, includeStable?: boolean,
 *   lookup?: string, reportInvalid?: boolean, report?: StartupHost['report'] }} input
 * @param {HostTransformer} [transform]
 * @param {StartupLogger} log
 */
function resolveInitialConfig (input, transform, log = bootstrapLog) {
  const reply = runResolver({
    operation: 'resolve_startup',
    resolved_only: true,
    settings_by_property: input.lookup === undefined,
    environment: input.environment,
    use_stable_config: input.includeStable,
    lookup: input.lookup,
    report_to_host: input.reportInvalid !== false,
    report_sources: input.reportInvalid !== false,
    skip_defaults: true,
  }, log, transform, { report: input.report })
  if (reply?.status === 'complete') return reply
}

/**
 * @param {string} name
 * @param {typeof process.env | undefined} environment
 * @param {boolean} includeStable
 */
function resolveRawEnvironment (name, environment, includeStable) {
  const reply = runResolver({
    operation: 'resolve_startup',
    lookup: name,
    raw_lookup: true,
    use_stable_config: includeStable,
    environment,
  })
  if (reply?.status === 'raw_lookup') return reply
}

/**
 * @param {typeof process.env} environment
 * @param {boolean} internalOnly
 */
function projectEnvironment (environment, internalOnly) {
  const entries = Object.entries(environment)
  const reply = runResolver({
    operation: 'project_environment',
    names: Object.fromEntries(entries.map(([name, value]) => [name, value !== undefined])),
    internal_only: internalOnly,
  })
  if (reply?.status === 'environment') {
    return Object.fromEntries(Object.entries(reply.entries).map(([name, index]) => [name, entries[index][1]]))
  }
}

/**
 * @param {{ operation: string, lookup?: string, report_to_host?: boolean } & Record<string, unknown>} body
 * @param {StartupLogger} log
 * @param {HostTransformer} [transform]
 * @param {StartupHost} [host]
 */
function runResolver (body, log = bootstrapLog, transform, host) {
  const state = getResolver(log)
  if (!state) return
  const hostValues = host?.hostValues ?? []
  let transforming = false
  let result
  try {
    result = request(state.resolver, body, effect => {
      /** @type {Pending & { deprecations?: DeprecationWarning[] }} */
      const reply = JSON.parse(effect.toString())
      transforming = true
      reportDeprecations(reply.deprecations)
      if (!transform) return
      const outcomes = reply.requests.map(({ key, input_name: inputName, origin, value }) => {
        const transformed = transform(key, decodeValue(value, hostValues), origin, value.kind === 'host', inputName)
        return transformed === undefined
          ? { status: 'reject' }
          : { status: 'accept', value: { kind: 'host', value: hostValues.push(transformed) - 1 } }
      })
      transforming = false
      return Buffer.from(JSON.stringify(outcomes))
    })
  } catch (error) {
    if (transforming) throw error
    log.debug('Cannot use the configuration resolver: %s', error.message)
    return
  }
  reportDeprecations(result?.deprecations)
  if (result?.status !== 'complete') return result
  if (body.report_to_host && (result.warnings?.length || result.telemetry?.length)) {
    const report = host?.report ?? require('./defaults').reportConfiguration
    report(result, log, hostValues, host?.originalOptions, body.lookup)
  }
  return { ...result, hostValues }
}

/** @param {DeprecationWarning[] | undefined} warnings */
function reportDeprecations (warnings) {
  if (!warnings) return
  for (const { code, message } of warnings) {
    let emit = deprecations.get(code)
    if (!emit) {
      emit = deprecate(() => {}, message, code)
      deprecations.set(code, emit)
    }
    emit()
  }
}

/**
 * @param {StartLayer[] | undefined} layers Omit layers to resolve defaults.
 * @param {HostTransformer | undefined} transform
 * @param {StartupLogger} log
 * @param {StartupHost} [host]
 */
function resolveStartup (layers, transform, log = bootstrapLog, host) {
  if (layers?.every(({ entries }) => entries.length === 0)) return
  const hasLayers = layers !== undefined
  const reply = runResolver({
    operation: 'resolve',
    resolved_only: hasLayers,
    settings_by_property: hasLayers,
    report_to_host: hasLayers,
    inputs: { layers, skip_defaults: hasLayers, report_sources: hasLayers },
  }, log, transform, host)
  if (reply?.status === 'complete') return reply
}

module.exports = {
  decodeValue,
  getCatalog,
  projectEnvironment,
  readStableConfig,
  request,
  resolveInitialConfig,
  resolveRawEnvironment,
  resolveStartup,
}
