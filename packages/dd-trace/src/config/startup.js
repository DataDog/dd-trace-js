'use strict'

const { join } = require('node:path')
const { deprecate, format } = require('node:util')

const directory = typeof __dirname === 'undefined' ? undefined : __dirname

/**
 * @typedef {'env_var' | 'local_stable_config' | 'fleet_stable_config' | 'code' | 'remote_config'} StartOrigin
 * @typedef {StartOrigin | 'default'} CoreOrigin
 * @typedef {{ name: string, value: string | boolean | number | null | WireValue, config_id?: string }} StartEntry
 * @typedef {{ origin: StartOrigin, entries: StartEntry[] }} StartLayer
 * @typedef {{ kind: 'boolean', value: boolean } | { kind: 'number', value: number | 'Infinity' | '-Infinity' | '-0' }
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
 * @typedef {ConfigurationReport & { status: 'observe_startup',
 *   phase: 'environment' | 'options' | 'diagnostics' }} StartupObservation
 * @typedef {(observation: StartupObservation) =>
 *   { environment: Record<string, string | undefined> } | { options: StartEntry[], more?: boolean } |
 *   undefined} StartupObserver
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
 * @typedef {{ hostValues?: unknown[], observe?: StartupObserver, originalOptions?: Map<string, unknown>,
 *   report?: typeof import('./defaults').reportConfiguration }} StartupHost
 * @typedef {{
 *   request: (request: Buffer) => Buffer,
 * }} NativeResolver
 * @typedef {{ resolver: NativeResolver, catalog: Catalog, depth: number,
 *   stableConfig?: StableConfigInfo }} ResolverState
 */

/** @type {(new () => NativeResolver) | null | undefined} */
let ConfigResolver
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
 * @returns {(Snapshot | Pending | StableReply | StartupObservation | CompiledSchema | RawLookup | EnvironmentReply
 *   | { status: 'manifest_missing' }) & { deprecations?: DeprecationWarning[] }}
 */
function request (resolver, body) {
  const state = layersResolver
  const depth = state?.resolver === resolver ? state.depth : 0
  const payload = depth > 0 ? { version: 1, depth, ...body } : { version: 1, ...body }
  let response
  // A WebAssembly filesystem import can reenter configuration while Rust is borrowing the resolver.
  layersResolver = undefined
  try {
    response = resolver.request(Buffer.from(JSON.stringify(payload)))
  } finally {
    layersResolver = state
  }
  /** @type {ReturnType<typeof request> | Failure} */
  const reply = JSON.parse(response.toString())
  if (reply.status === 'error') {
    throw new Error(reply.message)
  }
  return reply
}

/**
 * @param {StartupLogger} log
 */
function getResolverFactory (log) {
  if (ConfigResolver !== undefined) {
    return ConfigResolver
  }
  ConfigResolver = null
  // File reads in the native resolver do not pass through Node's permission checks.
  if (directory !== undefined && !('permission' in process)) {
    try {
      const binding = require(join(directory, 'config-core.node'))
      if (typeof binding.JsConfigResolver !== 'function') {
        throw new TypeError('The native configuration binding has no resolver')
      }
      ConfigResolver = binding.JsConfigResolver
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') {
        log.debug('Cannot use the native configuration resolver: %s', error.message)
      }
    }
  }
  if (ConfigResolver === null && globalThis.WebAssembly !== undefined) {
    ConfigResolver = require('./wasm-resolver')
  }
  return ConfigResolver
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
    if (reply.status !== 'schema') {
      throw new Error('The core returned an unexpected schema reply')
    }
    layersResolver = { resolver, catalog: reply.catalog, depth: -1 }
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
      const reply = runResolver({
        operation: 'read_stable_config',
        platform: process.platform,
        argv: process.argv,
        environment: readEnvironment(),
        retain: true,
      })
      if (!reply) return
      if (reply.status !== 'stable_config_ready') {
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
 * @param {StartupHost & { environment?: Record<string, string | undefined>, includeStable?: boolean,
 *   lookup?: string, reportInvalid?: boolean }} input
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
    observe: input.observe !== undefined,
    skip_defaults: true,
  }, log, transform, input)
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
    reportDeprecations(reply.deprecations)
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
  const readStable = body.operation === 'read_stable_config'
  state.depth++
  try {
    if (readStable) return request(state.resolver, body)
    return resolveRequest(state.resolver, body, transform, log, host)
  } catch (error) {
    if (!readStable) resetResolver(state.resolver, log)
    throw error
  } finally {
    state.depth--
  }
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
 * @param {NativeResolver} resolver
 * @param {object & { report_to_host?: boolean, lookup?: string }} input
 * @param {HostTransformer | undefined} transform
 * @param {StartupLogger} log
 * @param {StartupHost} [host]
 * @returns {StartupSnapshot | RawLookup | EnvironmentReply | undefined}
 */
function resolveRequest (resolver, input, transform, log, host) {
  const hostValues = host?.hostValues ?? []
  let next = input
  while (true) {
    let reply
    try {
      reply = request(resolver, next)
    } catch (error) {
      if (next !== input) resetResolver(resolver, log)
      const message = next === input
        ? 'Cannot use the configuration resolver: %s'
        : 'Cannot finish configuration resolution: %s'
      log.debug(message, error.message)
      return
    }

    if (reply.status === 'raw_lookup' || reply.status === 'environment') return reply
    reportDeprecations(reply.deprecations)
    if (input.report_to_host && (reply.status === 'complete' || reply.status === 'observe_startup') &&
      (reply.warnings?.length || reply.telemetry?.length)) {
      const report = host?.report ?? require('./defaults').reportConfiguration
      report(reply, log, hostValues, host?.originalOptions, input.lookup)
    }
    if (reply.status === 'complete') {
      return { ...reply, hostValues }
    }
    if (reply.status === 'observe_startup' && host?.observe) {
      next = { operation: 'continue_startup', phase: reply.phase, ...host.observe(reply) }
      continue
    }
    if (reply.status === 'pending' && transform) {
      const outcomes = reply.requests.map(({ key, input_name: inputName, origin, value }) => {
        const transformed = transform(key, decodeValue(value, hostValues), origin, value.kind === 'host', inputName)
        return transformed === undefined
          ? { status: 'reject' }
          : { status: 'accept', value: { kind: 'host', value: hostValues.push(transformed) - 1 } }
      })
      next = { operation: 'resume', outcomes }
      continue
    }
    return
  }
}

/**
 * @param {NativeResolver} resolver
 * @param {StartupLogger} log
 */
function resetResolver (resolver, log) {
  try {
    request(resolver, { operation: 'cancel' })
  } catch (error) {
    layersResolver = undefined
    log.debug('Cannot reset the configuration resolver: %s', error.message)
  }
}

/**
 * @param {StartLayer[] | undefined} layers Omit layers to resolve defaults.
 * @param {HostTransformer | undefined} transform
 * @param {StartupLogger} log
 * @param {StartupHost['report']} [report]
 */
function resolveStartup (layers, transform, log = bootstrapLog, report) {
  if (layers?.every(({ entries }) => entries.length === 0)) return
  const hasLayers = layers !== undefined
  const reply = runResolver({
    operation: 'resolve',
    resolved_only: hasLayers,
    settings_by_property: hasLayers,
    report_to_host: hasLayers,
    inputs: { layers, skip_defaults: hasLayers, report_sources: hasLayers },
  }, log, transform, { report })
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
