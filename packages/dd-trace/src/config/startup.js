'use strict'

const { readFileSync } = require('node:fs')
const { join } = require('node:path')

const manifestPath = join(__dirname, 'supported-configurations.prepared.json')

/**
 * @typedef {'env_var' | 'local_stable_config' | 'fleet_stable_config' | 'code'} StartOrigin
 * @typedef {StartOrigin | 'default'} CoreOrigin
 * @typedef {{ name: string, value: string | WireValue, config_id?: string }} StartEntry
 * @typedef {{ origin: StartOrigin, entries: StartEntry[] }} StartLayer
 * @typedef {{ kind: 'boolean', value: boolean } | { kind: 'number', value: number | 'Infinity' | '-Infinity' | '-0' }
 * | { kind: 'string' | 'json', value: string } | { kind: 'host', value: number }
 * | { kind: 'array', value: WireValue[] } | { kind: 'map', value: Record<string, string> }} WireValue
 * @typedef {{ name: string, input_name?: string, origin: CoreOrigin, config_id?: string, input: string | WireValue,
 *   parsed?: WireValue, value: WireValue | null }} SourceEvent
 * @typedef {{ kind: 'invalid_value' | 'disallowed_value' | 'transform_rejected' | 'unknown_option' }
 * | { kind: 'transform_warning', message: string }} DiagnosticProblem
 * @typedef {{
 *   name: string,
 *   input_name?: string,
 *   origin: CoreOrigin,
 *   problem: DiagnosticProblem,
 * }} Diagnostic
 * @typedef {{ name: string, property: string, resolved: { origin: CoreOrigin, value: WireValue, config_id?: string }
 *   | null }} Setting
 * @typedef {{ status: 'complete', settings: Setting[], diagnostics: Diagnostic[], sources: SourceEvent[] }} Snapshot
 * @typedef {{ status: 'pending', requests: { slot: number, key: string, origin: CoreOrigin, value: WireValue }[] }}
 *   Pending
 * @typedef {{ status: 'error', message: string }} Failure
 * @typedef {Snapshot & { hostValues: unknown[] }} StartupSnapshot
 * @typedef {(name: string, value: unknown, origin: CoreOrigin) => unknown} HostTransformer
 * @typedef {Pick<typeof import('../log'), 'debug'>} StartupLogger
 * @typedef {{
 *   request: (request: Buffer) => Buffer,
 * }} NativeResolver
 * @typedef {{ manifest: string, names: string[] }} BootstrapManifest
 * @typedef {{
 *   major: number,
 *   bindings: object[],
 *   bootstrap?: BootstrapManifest,
 *   codeRules?: Record<string, import('./prepare-core-manifest').CodeRule>,
 *   defaults?: Record<string, WireValue | null>,
 * }} CoreManifestMetadata
 * @typedef {{ config?: CoreManifestMetadata, failure?: Error }} CoreArtifacts
 * @typedef {{
 *   type: 'host', configurationNames: string[], internalPropertyName?: string, transform: 'node.programmatic',
 * }} ProgrammaticHostDefinition
 */

/** @type {CoreArtifacts | undefined} */
let artifacts
/** @type {NativeResolver | null | undefined} */
let bootstrapResolver
/** @type {(new () => NativeResolver) | null | undefined} */
let ConfigResolver

/** @type {StartupLogger} */
const bootstrapLog = {
  /**
   * @param {string} message
   * @param {string} detail
   */
  debug (message, detail) {
    return require('../log').debug(message, detail)
  },
}

function loadCoreArtifacts () {
  try {
    /** @type {CoreManifestMetadata} */
    const config = JSON.parse(readFileSync(join(__dirname, 'core-config-transforms.json'), 'utf8'))
    return { config }
  } catch (error) {
    return error.code === 'ENOENT' ? {} : { failure: error }
  }
}

/**
 * @param {number} major
 * @returns {CoreArtifacts}
 */
function getCoreArtifacts (major) {
  artifacts ??= loadCoreArtifacts()
  return artifacts.config?.major === major ? artifacts : { failure: artifacts.failure }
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
    case 'map':
      // Assigning string values to an ordinary object ignores the __proto__ key.
      Reflect.deleteProperty(encoded.value, '__proto__')
      return encoded.value
    case 'host':
      return hostValues?.[encoded.value]
    default:
      return encoded?.value
  }
}

/**
 * @param {NativeResolver} resolver
 * @param {object} body
 * @returns {Snapshot | Pending}
 */
function request (resolver, body) {
  /** @type {Snapshot | Pending | Failure} */
  const reply = JSON.parse(resolver.request(Buffer.from(JSON.stringify({ version: 1, ...body }))).toString())
  if (reply.status === 'error') {
    throw new Error(reply.message)
  }
  return reply
}

/**
 * @param {number} major
 * @param {StartupLogger} log
 */
function startupConfig (major, log) {
  const { config, failure } = getCoreArtifacts(major)
  if (failure) {
    log.debug('Cannot load the prepared configuration manifest: %s', failure.message)
  }
  return config
}

/**
 * @param {StartupLogger} log
 */
function getResolverFactory (log) {
  if (ConfigResolver !== undefined) {
    return ConfigResolver
  }
  // Discovery probes the installed prebuild directories, including when the capability is absent.
  ConfigResolver = null
  try {
    const extras = require('@datadog/libdatadog-extras')
    ConfigResolver = extras.maybeLoad('config_core')?.JsConfigResolver ?? null
  } catch (error) {
    log.debug('Cannot use the native configuration resolver: %s', error.message)
  }
  return ConfigResolver
}

/**
 * @param {StartupLogger} log
 * @returns {NativeResolver | undefined}
 */
function openResolver (log) {
  const Resolver = getResolverFactory(log)
  if (Resolver !== null) {
    try {
      return new Resolver()
    } catch (error) {
      log.debug('Cannot use the native configuration resolver: %s', error.message)
    }
  }
}

/**
 * @param {number} major
 * @param {StartupLogger} log
 */
function hasStartupResolver (major, log) {
  return startupConfig(major, log) !== undefined && getResolverFactory(log) !== null
}

/**
 * @param {NativeResolver} resolver
 * @param {object} input
 * @param {HostTransformer | undefined} transform
 * @param {StartupLogger} log
 * @param {unknown[]} [hostValues]
 * @returns {StartupSnapshot | undefined}
 */
function resolveRequest (resolver, input, transform, log, hostValues) {
  let reply
  try {
    reply = request(resolver, input)
  } catch (error) {
    log.debug('Cannot use the native configuration resolver: %s', error.message)
    return
  }

  hostValues ??= []
  if (reply.status === 'pending') {
    if (transform === undefined) {
      return
    }
    const outcomes = reply.requests.map(({ key, origin, value }) => {
      const transformed = transform(key, decodeValue(value, hostValues), origin)
      return transformed === undefined
        ? { status: 'reject' }
        : { status: 'accept', value: { kind: 'host', value: hostValues.push(transformed) - 1 } }
    })
    try {
      reply = /** @type {Snapshot} */ (request(resolver, { operation: 'resume', outcomes }))
    } catch (error) {
      log.debug('Cannot finish native configuration resolution: %s', error.message)
      return
    }
  }
  return { ...reply, hostValues }
}

/**
 * @param {BootstrapManifest} bootstrap
 * @param {string} name
 * @param {string} value
 * @param {Exclude<StartOrigin, 'code'>} origin
 * @returns {string | boolean | undefined}
 */
function resolveBootstrapValue (bootstrap, name, value, origin) {
  if (bootstrapResolver === null) {
    return
  }
  const initialized = bootstrapResolver !== undefined
  const retained = bootstrapResolver
  // A native error can load the logger, which reads bootstrap settings itself.
  bootstrapResolver = null
  const resolver = retained ?? openResolver(bootstrapLog)
  if (!resolver) {
    return
  }
  const inputs = { layers: [{ origin, entries: [{ name, value }] }], skip_defaults: true }
  const input = initialized
    ? { operation: 'resolve', resolved_only: true, inputs }
    : {
        operation: 'initialize',
        resolved_only: true,
        inputs,
        manifest: { kind: 'json', value: bootstrap.manifest },
        policy: { numbers: 'ecma_script' },
      }
  const snapshot = resolveRequest(resolver, input, undefined, bootstrapLog)
  if (snapshot) {
    bootstrapResolver = resolver
    return /** @type {string | boolean | undefined} */ (decodeValue(snapshot.settings[0]?.resolved?.value))
  }
}

/**
 * @param {StartLayer[]} layers
 * @param {number} major
 * @param {HostTransformer | undefined} transform
 * @param {StartupLogger} log
 * @param {Record<string, Array<import('./prepare-core-manifest').PreparedDefinition | ProgrammaticHostDefinition>>}
 *   [codeRules]
 * @param {unknown[]} [hostValues]
 */
function resolveStartup (layers, major, transform, log, codeRules, hostValues) {
  const config = startupConfig(major, log)
  if (!config || layers.every(({ entries }) => entries.length === 0)) {
    return
  }
  const resolver = openResolver(log)
  if (resolver) {
    return resolveRequest(resolver, {
      operation: 'resolve_once',
      resolved_only: true,
      manifest: codeRules === undefined
        ? { kind: 'path', value: manifestPath }
        : { kind: 'json', value: JSON.stringify({ version: '2', supportedConfigurations: codeRules }) },
      policy: { numbers: 'ecma_script', coerce_code: codeRules !== undefined },
      host_transforms: codeRules === undefined
        ? config.bindings
        : hostValues && [{ name: 'node.programmatic', input: 'host', output: 'host', slot: 0 }],
      inputs: { layers, skip_defaults: true, report_sources: true },
    }, transform, log, hostValues)
  }
}

/**
 * @param {number} major
 * @param {StartupLogger} log
 * @returns {((layer: StartLayer, transform: HostTransformer) => StartupSnapshot | undefined) | undefined}
 */
function createStartupSession (major, log) {
  const config = startupConfig(major, log)
  if (!config) {
    return
  }
  const resolver = openResolver(log)
  if (!resolver) {
    return
  }
  const initialized = resolveRequest(resolver, {
    operation: 'initialize',
    resolved_only: true,
    manifest: { kind: 'path', value: manifestPath },
    policy: { numbers: 'ecma_script' },
    host_transforms: config.bindings,
    inputs: { skip_defaults: true },
  }, undefined, log)
  if (initialized) {
    return (layer, transform) => resolveRequest(resolver, {
      operation: 'resolve',
      resolved_only: true,
      inputs: { layers: [layer], skip_defaults: true, report_sources: true },
    }, transform, log)
  }
}

module.exports = {
  createStartupSession,
  decodeValue,
  getCoreArtifacts,
  hasStartupResolver,
  request,
  resolveBootstrapValue,
  resolveStartup,
}
