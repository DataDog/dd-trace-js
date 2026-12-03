'use strict'

/* eslint-disable eslint-rules/eslint-process-env */

/**
 * @typedef {object} SupportedConfigurationEntry
 * @property {string} implementation
 * @property {string} type
 * @property {string|number|boolean|null|object|unknown[]} default
 * @property {string[]} [aliases]
 * @property {string[]} [configurationNames]
 * @property {string} [internalPropertyName]
 * @property {string} [namespace] Nests the canonical env name under this property path (e.g. `telemetry`).
 * @property {string} [transform]
 * @property {string} [allowed]
 * @property {string} [description]
 * @property {string|boolean} [deprecated]
 * @property {boolean} [sensitive] Excludes the configuration value from configuration telemetry.
 */

/**
 * @typedef {object} SupportedConfigurationsJson
 * @property {Record<`DD_${string}` | `OTEL_${string}`, SupportedConfigurationEntry[]>} supportedConfigurations
 * @property {Record<string, SupportedConfigurationEntry[]>} [programmaticConfigurations]
 */

const { DD_MAJOR } = require('../../../../version')
const {
  decodeValue,
  getCoreArtifacts,
  projectEnvironment,
  readStableConfig,
  resolveInitialConfig,
  resolveRawEnvironment,
} = require('./startup')
const catalog = getCoreArtifacts(DD_MAJOR).config?.catalog
const settings = catalog?.settings ?? {}
const aliasToCanonical = catalog?.env_aliases ?? {}

/**
 * Types for environment variable handling.
 *
 * @typedef {keyof typeof import('./supported-configurations.json').supportedConfigurations} SupportedEnvKey
 * @typedef {Partial<typeof process.env> & Partial<Record<SupportedEnvKey, string|undefined>>} TracerEnv
 */

const scalarValues = new Map()

function getStartupEnvironment () {
  const environment = Object.create(null)
  for (const [name, value] of Object.entries(process.env)) {
    if (typeof value === 'string') environment[name] = value
  }
  return environment
}

function getStableConfig () {
  return readStableConfig(DD_MAJOR, getStartupEnvironment)
}

/**
 * @param {Set<string> | undefined} names
 * @param {string} name
 * @param {string[] | undefined} aliases
 */
function hasStableValue (names, name, aliases) {
  return !!names?.size && (names.has(name) || aliases?.some(alias => names.has(alias)) === true)
}

/**
 * Copy only the live values that the resolver can consider for this lookup.
 *
 * @param {string} name
 * @param {string | undefined} value
 * @param {string[] | undefined} aliases
 */
function lookupEnvironment (name, value, aliases) {
  if (value !== undefined) return { [name]: value }
  if (!aliases) return

  let environment
  for (const alias of aliases) {
    const value = process.env[alias]
    if (value !== undefined) {
      environment ??= {}
      environment[alias] = value
    }
  }
  return environment
}

/**
 * @param {string} name
 */
function isSupportedConfiguration (name) {
  return Object.hasOwn(settings, name) || Object.hasOwn(aliasToCanonical, name)
}

function validateAccess (name) {
  if (catalog && (name.startsWith('DD_') || name.startsWith('OTEL_')) &&
    !isSupportedConfiguration(name)) {
    throw new Error(`Missing ${name} env/configuration in "supported-configurations.json" file.`)
  }
}

/**
 * @param {string} name Canonical or alias environment variable name.
 * @param {Record<string, string | undefined> | undefined} environment
 * @param {boolean} includeStable
 * @param {boolean} reportInvalid
 */
function resolveEnvironment (name, environment, includeStable, reportInvalid) {
  const canonical = aliasToCanonical[name] ?? name
  const definition = settings[canonical]
  if (!definition) return
  const input = { lookup: name, environment, includeStable, reportInvalid }
  const snapshot = resolveInitialConfig(input, DD_MAJOR, (key, parsed, origin) => {
    const { transformers } = require('./parsers')
    const transform = /** @type {import('./config-types').ConfigurationOption['transformer']} */ (
      transformers[definition.transform]
    )
    return transform?.(parsed, key, origin, reportInvalid)
  })
  const resolved = snapshot?.settings[0]?.resolved
  if (resolved) {
    return {
      name: resolved.input_name ?? canonical,
      value: /** @type {string | number | boolean | object | undefined} */ (
        decodeValue(resolved.value, snapshot.hostValues)
      ),
      cacheable: !snapshot.warnings?.length && !snapshot.diagnostics?.length &&
        (resolved.value.kind === 'boolean' || resolved.value.kind === 'number' || resolved.value.kind === 'string'),
    }
  }
}

/**
 * @param {string} name
 * @param {boolean} reportInvalid
 */
function lookupConfiguration (name, reportInvalid) {
  const stable = getStableConfig()
  const raw = process.env[name]
  const fallbackNames = settings[name]?.aliases
  const canonical = aliasToCanonical[name] ?? name
  const cacheable = fallbackNames === undefined && settings[canonical]?.transform === undefined
  const cached = cacheable && scalarValues.get(name)
  if (cached && cached.raw === raw && cached.stable === stable) {
    return cached.resolved
  }

  const includeStable = hasStableValue(stable?.names, name, fallbackNames)
  const environment = lookupEnvironment(name, raw, fallbackNames)
  if (!environment && !includeStable) return

  const resolved = resolveEnvironment(name, environment, includeStable, reportInvalid)
  if (cacheable && resolved?.cacheable) {
    scalarValues.set(name, { raw, stable, resolved })
  }
  return resolved
}

/**
 * Returns the registered default for a configuration — the same value Config
 * resolves when no environment source sets it.
 *
 * @param {string} name Canonical or alias environment variable name.
 * @returns {string | number | boolean | object | undefined}
 */
function getRegisteredDefault (name) {
  const canonical = aliasToCanonical[name] ?? name
  const encoded = getCoreArtifacts(DD_MAJOR).config?.defaults?.[canonical]
  if (encoded !== undefined) {
    return decodeValue(encoded)
  }
  return require('./defaults').defaults[settings[canonical]?.property ?? canonical]
}

/** @typedef {import('./generated-config-types').GeneratedEnvVarConfig} GeneratedEnvVarConfig */

/**
 * Returns the value stored at the given name, assumed to be in environment variable format,
 * from the supported env sources (process.env, local stable config, fleet stable config).
 * Falls back to aliases if the canonical name is not set.
 *
 * The raw value is parsed and transformed exactly as Config does when it reads environment
 * sources, so the returned value is typed (boolean, number, array, map, ...) rather than the
 * raw string. A literal supported name resolves to its specific configured type.
 *
 * When the name is not set in any source, the registered default is returned, so callers can
 * use the value directly. Callers that must distinguish an explicitly configured value from the
 * default (e.g. an OTel fallback that only applies when the option is unset) pass `skipDefault`
 * to receive `undefined` for an unset value instead. All sources (process.env, local and fleet
 * stable config) are read in both modes.
 *
 * @template {keyof GeneratedEnvVarConfig} TName
 * @overload
 * @param {TName} name Environment variable name
 * @returns {GeneratedEnvVarConfig[TName]}
 */
/**
 * @template {keyof GeneratedEnvVarConfig} TName
 * @overload
 * @param {TName} name Environment variable name
 * @param {boolean} skipDefault Return `undefined` instead of the registered default when unset.
 * @returns {GeneratedEnvVarConfig[TName] | undefined}
 */
/**
 * @overload
 * @param {string} name Environment variable name
 * @param {boolean} [skipDefault] Return `undefined` instead of the registered default when unset.
 * @returns {string | number | boolean | object | undefined}
 */
/**
 * @param {string} name
 * @param {boolean} [skipDefault]
 * @throws {Error} if the configuration is not supported
 */
function getValueFromEnvSources (name, skipDefault) {
  if (!catalog) return
  if (!isSupportedConfiguration(name)) {
    throw new Error(`Missing ${name} env/configuration in "supported-configurations.json" file.`)
  }

  const resolved = lookupConfiguration(name, true)
  if (resolved) {
    return resolved.value
  }

  return skipDefault ? undefined : getRegisteredDefault(name)
}

/**
 * Read the OpenTelemetry log level for the logger's debug fallback.
 */
function getOtelLogLevelFromProcessEnv () {
  // eslint-disable-next-line eslint-rules/eslint-env-aliases
  const name = 'OTEL_LOG_LEVEL'
  const value = process.env[name]
  if (value !== undefined) {
    return resolveEnvironment(name, { [name]: value }, false, false)?.value
  }
}

module.exports = {
  getOtelLogLevelFromProcessEnv,
  getStableConfig,
  getStartupEnvironment,
  getValueFromEnvSources,
  isSupportedConfiguration,

  /**
   * Returns the environment variables that are supported by the tracer
   * (including all non-Datadog/OTEL specific environment variables).
   *
   * This should only be called once in config.js to avoid copying the object frequently.
   *
   * @param {typeof process.env} [source] The environment to read from
   * @param {boolean} [internalOnly] Only return configurations marked as internal
   * @returns {TracerEnv} The environment variables
   */
  getEnvironmentVariables (source = process.env, internalOnly = false) {
    return projectEnvironment(source, internalOnly, DD_MAJOR) ?? (internalOnly ? {} : { ...source })
  },

  getEnvironmentVariable (name) {
    validateAccess(name)
    const raw = process.env[name]
    if (raw !== undefined) return raw
    const environment = lookupEnvironment(name, raw, settings[name]?.aliases)
    if (environment) return resolveRawEnvironment(name, environment, false, DD_MAJOR)?.value
  },

  /**
   * Returns the actual environment variable name used for a supported configuration
   * from a specific environment-based source.
   *
   * @param {string} name Environment variable name
   * @returns {string|undefined}
   */
  getConfiguredEnvName (name) {
    validateAccess(name)

    const aliases = settings[name]?.aliases
    const includeStable = hasStableValue(getStableConfig()?.names, name, aliases)
    const raw = process.env[name]
    if (raw !== undefined && !includeStable) return name
    const environment = lookupEnvironment(name, raw, aliases)
    if (environment || includeStable) {
      return resolveRawEnvironment(name, environment, includeStable, DD_MAJOR)?.name
    }
  },

  /**
   * Returns the environment variable name from the highest-priority source whose value is valid.
   *
   * @param {string} name Environment variable name
   */
  getValidatedConfiguredEnvName (name) {
    validateAccess(name)

    return lookupConfiguration(name, false)?.name
  },
}
