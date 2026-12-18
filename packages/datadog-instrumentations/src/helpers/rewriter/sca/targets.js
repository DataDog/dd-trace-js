'use strict'

const NODE_MODULES = '/node_modules/'

/** @type {Map<string, string>|undefined} module path (`name/filePath`) to module name */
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
  const moduleName = getTargets().get(modulePath)
  if (moduleName === undefined) return

  return { moduleName, filePath: modulePath.slice(moduleName.length + 1) }
}

/**
 * The vulnerable functions that Runtime SCA reachability rewrites to report their execution, as code-transformer
 * configs. The list is generated from the reachable-symbol advisories and never lists a file that is already an APM
 * rewrite target.
 *
 * @returns {Array<{ module: { name: string, versionRange: string, filePath: string }, channelName: string }>}
 */
function getScaInstrumentations () {
  return require('./instrumentations.json')
}

function getTargets () {
  if (targets === undefined) {
    targets = new Map()
    for (const { module: { name, filePath } } of getScaInstrumentations()) {
      targets.set(`${name}/${filePath}`, name)
    }
  }
  return targets
}

function isScaEnabled () {
  // Read without its registered default, so a loader worker never loads the configuration defaults table.
  enabled ??= require('../../../../../dd-trace/src/config/helper')
    .getValueFromEnvSources('DD_APPSEC_SCA_ENABLED', true) === true
  return enabled
}

module.exports = { getScaInstrumentations, getScaRewriteTarget }
