'use strict'

const { builtinModules } = require('node:module')

// Where the ESM wrappers of bundler plugins leave the version of their package, by the URL of its directory.
const BUNDLED_VERSIONS = Symbol.for('dd-trace.bundled-versions')

/**
 * @param {string} moduleName
 */
function stripNodePrefix (moduleName) {
  return moduleName.startsWith('node:') ? moduleName.slice(5) : moduleName
}

const builtinModuleNames = new Set(builtinModules.map(stripNodePrefix))

/**
 * @param {string} moduleName
 */
function isNodeBuiltinModuleName (moduleName) {
  return builtinModuleNames.has(stripNodePrefix(moduleName))
}

/**
 * @param {string} moduleName
 */
function isBuiltinModuleName (moduleName) {
  return moduleName === 'electron' || isNodeBuiltinModuleName(moduleName)
}

/**
 * @param {string} moduleName
 */
function normalizeModuleName (moduleName) {
  const stripped = stripNodePrefix(moduleName)
  return builtinModuleNames.has(stripped) ? stripped : moduleName
}

/**
 * @param {string} moduleName
 */
function isRelativeRequire (moduleName) {
  return moduleName.startsWith('./') || moduleName.startsWith('../')
}

module.exports = {
  BUNDLED_VERSIONS,
  isBuiltinModuleName,
  isNodeBuiltinModuleName,
  isRelativeRequire,
  normalizeModuleName,
}
