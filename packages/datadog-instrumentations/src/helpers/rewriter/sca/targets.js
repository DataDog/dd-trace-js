'use strict'

const { readFileSync } = require('node:fs')

const { getRewriteTarget } = require('../targets')

const NODE_MODULES = '/node_modules/'
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/

/**
 * A code-transformer config for one of the ways a vulnerable function can be defined. The configs of a function share
 * its channel name.
 *
 * @typedef {object} ScaInstrumentation
 * @property {{ name: string, versionRange: string, filePath: string }} module
 * @property {string} channelName
 * @property {object} [functionQuery]
 * @property {string} [astQuery]
 */

/**
 * A record of the CVE data, in the format of the Runtime SCA reachability RFC. Its fields are checked before use.
 *
 * @typedef {{ id?: unknown, lang?: unknown, dependency_name?: unknown, package_versions?: unknown, targets?: unknown }}
 *   CveRecord
 */

/** @type {ScaInstrumentation[]|undefined} */
let instrumentations

/** @type {Map<string, ScaInstrumentation[]>|undefined} module path (`name/filePath`) to the configs of its file */
let targets

/** @type {boolean|undefined} */
let enabled

/**
 * @param {string} filename Path or `file://` URL, with forward slashes
 * @returns {import('../targets').RewriteTarget|undefined}
 */
function getScaRewriteTarget (filename) {
  if (!isScaEnabled()) return

  const nodeModulesIndex = filename.lastIndexOf(NODE_MODULES)
  if (nodeModulesIndex === -1) return

  const modulePath = filename.slice(nodeModulesIndex + NODE_MODULES.length)
  const fileInstrumentations = getTargets().get(modulePath)
  if (fileInstrumentations === undefined) return

  const moduleName = fileInstrumentations[0].module.name
  return { moduleName, filePath: modulePath.slice(moduleName.length + 1) }
}

/**
 * @param {string} moduleName
 * @param {string} filePath
 * @returns {ScaInstrumentation[]}
 */
function getScaFileInstrumentations (moduleName, filePath) {
  return getTargets().get(`${moduleName}/${filePath}`) ?? []
}

/**
 * The vulnerable functions that Runtime SCA reachability rewrites to report their execution, converted from the CVE
 * data: the bundled one, or the file that `_DD_APPSEC_SCA_CVE_FILE` names instead. A file that is already an APM
 * rewrite target is left out, because the APM rewrite takes precedence.
 *
 * @returns {ScaInstrumentation[]}
 */
function getScaInstrumentations () {
  instrumentations ??= toInstrumentations(loadCveData())
  return instrumentations
}

/**
 * @returns {Array<CveRecord|null>}
 */
function loadCveData () {
  const file = require('../../../../../dd-trace/src/config/helper').getEnvironmentVariable('_DD_APPSEC_SCA_CVE_FILE')
  try {
    const { targets } = file === undefined ? require('./cve-data.json') : JSON.parse(readFileSync(file, 'utf8'))
    if (Array.isArray(targets)) return targets

    getLog().warn('Runtime SCA found no CVE data records in %s', file ?? 'bundled CVE data')
  } catch (error) {
    getLog().warn('Runtime SCA could not load the CVE data from %s: %s', file ?? 'bundled CVE data', error.message)
  }

  return []
}

/**
 * @param {Array<CveRecord|null>} records
 * @returns {ScaInstrumentation[]}
 */
function toInstrumentations (records) {
  /** @type {Map<string, { name: string, filePath: string, qualifiedName: string, versionRanges: Set<string> }>} */
  const functions = new Map()

  for (const record of records) {
    if (record?.lang !== 'nodejs') continue

    const { id, dependency_name: name, package_versions: versionRanges, targets } = record
    if (typeof id !== 'string' || typeof name !== 'string' || !isStringList(versionRanges) || !isStringList(targets)) {
      getLog().debug('Runtime SCA skips the invalid CVE data record %s', id)
      continue
    }

    for (const target of targets) {
      const vulnerableFunction = parseTarget(name, target)
      if (vulnerableFunction === undefined) {
        getLog().debug('Runtime SCA skips the invalid target %s of %s', target, id)
        continue
      }

      let entry = functions.get(target)
      if (entry === undefined) {
        entry = { ...vulnerableFunction, versionRanges: new Set() }
        functions.set(target, entry)
      }
      for (const versionRange of versionRanges) entry.versionRanges.add(versionRange)
    }
  }

  const result = []
  for (const { name, filePath, qualifiedName, versionRanges } of functions.values()) {
    if (getRewriteTarget(`${NODE_MODULES}${name}/${filePath}`)) {
      getLog().debug('Runtime SCA skips %s/%s, which is an APM rewrite target', name, filePath)
      continue
    }

    const module = { name, versionRange: [...versionRanges].join(' || '), filePath }
    const channelName = `${filePath}:${qualifiedName}`
    for (const query of getQueries(qualifiedName)) result.push({ module, channelName, ...query })
  }

  return result
}

/**
 * @param {string} name Package name
 * @param {string} target `<package>/<file inside the package>:<function name or Class.method>`
 */
function parseTarget (name, target) {
  const separator = target.indexOf(':')
  if (separator <= name.length + 1 || !target.startsWith(`${name}/`)) return

  const qualifiedName = target.slice(separator + 1)
  const parts = qualifiedName.split('.')
  if (parts.length > 2 || !parts.every(part => IDENTIFIER.test(part))) return

  return { name, filePath: target.slice(name.length + 1, separator), qualifiedName }
}

/**
 * The target names a function as it is defined, but not the syntax that defines it, so each possible definition gets
 * a query.
 *
 * @param {string} qualifiedName
 * @returns {Array<{ functionQuery: object }|{ astQuery: string }>}
 */
function getQueries (qualifiedName) {
  const [objectName, propertyName] = qualifiedName.split('.')
  if (propertyName === undefined) {
    return [
      { functionQuery: { functionName: objectName } },
      {
        astQuery: `:matches(VariableDeclarator[id.name="${objectName}"], ` +
          `AssignmentExpression[left.name="${objectName}"]) > :matches(FunctionExpression, ArrowFunctionExpression), ` +
          `FunctionExpression[id.name="${objectName}"]`,
      },
    ]
  }

  return [
    { functionQuery: { className: objectName, methodName: propertyName } },
    { functionQuery: { objectName, propertyName } },
    // The transformer has no query for a method assigned to a prototype.
    {
      astQuery: `AssignmentExpression[left.object.object.name="${objectName}"]` +
        `[left.object.property.name="prototype"][left.property.name="${propertyName}"] > [async]`,
    },
  ]
}

/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
function isStringList (value) {
  return Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string')
}

function getTargets () {
  if (targets === undefined) {
    targets = new Map()
    for (const instrumentation of getScaInstrumentations()) {
      const modulePath = `${instrumentation.module.name}/${instrumentation.module.filePath}`
      const fileInstrumentations = targets.get(modulePath)
      if (fileInstrumentations === undefined) {
        targets.set(modulePath, [instrumentation])
      } else {
        fileInstrumentations.push(instrumentation)
      }
    }
  }
  return targets
}

// Loaded on the first message, so loader workers that never log don't load the logger.
function getLog () {
  return require('../../../../../dd-trace/src/log')
}

function isScaEnabled () {
  // Read without its registered default, so a loader worker never loads the configuration defaults table.
  enabled ??= require('../../../../../dd-trace/src/config/helper')
    .getValueFromEnvSources('DD_APPSEC_SCA_ENABLED', true) === true
  return enabled
}

module.exports = { getScaFileInstrumentations, getScaInstrumentations, getScaRewriteTarget }
