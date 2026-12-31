'use strict'

const satisfies = require('../../../../../../vendor/dist/semifies')
const log = require('../../../../../dd-trace/src/log')
const {
  ESM_REWRITE_MARKER,
  appendPublish,
  getDcPolyfillSpecifier,
  getModuleType,
  getSourceText,
  getVersion,
  inlineSourceMap,
  transformSource,
} = require('../utils')
const { getScaFileInstrumentations, getScaInstrumentations } = require('./targets')

// Published on the application thread by a Runtime SCA target whose vulnerable functions were not all rewritten.
const SCA_REWRITE_FAILED_CHANNEL = 'dd-trace:sca:rewrite:failed'
/** @type {Set<string>} channel names of the entry points instrumented by the running rewrite */
const instrumentedEntries = new Set()

/** @type {import('../utils').InstrumentationMatcher|undefined} */
let matcherCjs
/** @type {import('../utils').InstrumentationMatcher|undefined} */
let matcherEsm

/**
 * @param {string|Buffer|ArrayBuffer|Uint8Array} content
 * @param {string} filename Normalized path of the target
 * @param {string|undefined} format
 * @param {import('../targets').RewriteTarget} target
 * @returns {string|Buffer|ArrayBuffer|Uint8Array}
 */
function rewrite (content, filename, format, target) {
  const { moduleName, filePath } = target
  const version = getVersion(filename, filePath)
  if (!version) return content

  const configs = getScaFileInstrumentations(moduleName, filePath)
    .filter(({ module }) => satisfies(version, module.versionRange))
  if (configs.length === 0) return content

  const source = getSourceText(content)
  const moduleType = getModuleType(format, source)
  const isEsm = moduleType === 'esm'
  if (isEsm && source.includes(ESM_REWRITE_MARKER)) return content
  /** @type {{ code: string, map?: string|object }} */
  let rewritten = { code: source }

  instrumentedEntries.clear()
  try {
    const transformer = getMatcher(moduleType).getTransformer(moduleName, version, filePath)
    rewritten = transformSource(transformer, source, moduleType)
  } catch (error) {
    instrumentedEntries.clear()
    log.error('Error rewriting %s for Runtime SCA', filename, error)
  }
  // A class query also matches the class itself, so the transformer regenerates the file even when no method matched.
  if (instrumentedEntries.size === 0) rewritten = { code: source }

  let { code, map } = rewritten
  const failedChannels = new Set()
  for (const { channelName } of configs) {
    if (!instrumentedEntries.has(channelName)) failedChannels.add(channelName)
  }
  if (failedChannels.size > 0) {
    const channelNames = [...failedChannels]
    code = appendPublish(code, SCA_REWRITE_FAILED_CHANNEL, { moduleName, version, filePath, channelNames }, moduleType)
  }

  if (isEsm && (code !== source || map)) code += ESM_REWRITE_MARKER
  return inlineSourceMap(code, map)
}

/**
 * @param {'cjs'|'esm'} moduleType
 * @returns {import('../utils').InstrumentationMatcher}
 */
function getMatcher (moduleType) {
  if (moduleType === 'esm') {
    matcherEsm ??= createMatcher(getDcPolyfillSpecifier(moduleType))

    return matcherEsm
  }

  matcherCjs ??= createMatcher(getDcPolyfillSpecifier(moduleType))

  return matcherCjs
}

/**
 * @param {string|undefined} dcModule
 * @returns {import('../utils').InstrumentationMatcher}
 */
function createMatcher (dcModule) {
  const { create } = require('../../../../../../vendor/dist/@apm-js-collab/code-transformer')
  const { publishEntry } = require('./entry')

  // Every SCA target only reports that it ran, whatever its descriptor says.
  const transform = (state, node, parent, ancestry) => {
    if (publishEntry(state, node, parent, ancestry)) instrumentedEntries.add(state.channelName)
  }

  return create(getScaInstrumentations().map(config => ({
    ...config,
    functionQuery: { ...config.functionQuery, index: null },
    transform,
  })), dcModule)
}

module.exports = { rewrite }
