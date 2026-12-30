'use strict'

const { fileURLToPath } = require('node:url')

const log = require('../../../../dd-trace/src/log')
const { getDisabledInstrumentations } = require('../instrumentation-utils')
const instrumentations = require('./instrumentations')
const { getScaRewriteTarget } = require('./sca/targets')
const { getRewriteTarget } = require('./targets')
const {
  ESM_REWRITE_MARKER,
  appendPublish,
  getDcPolyfillSpecifier,
  getModuleType,
  getSourceText,
  getVersion,
  inlineSourceMap,
  transformSource,
} = require('./utils')

/**
 * @typedef {(content: string|Buffer|ArrayBuffer|Uint8Array, filename: string, format?: string,
 *   target?: { moduleName: string, filePath: string, activate?: boolean, sourceMatch?: string },
 *   sourceMap?: string|object) =>
 *   { code: string|Buffer|ArrayBuffer|Uint8Array, map?: string|object }} BundlerRewriter
 */

// Asynchronous loader workers have their own module graph and cannot receive disable() calls made on the main thread.
const disabled = getDisabledInstrumentations()

// Matchers are built on the first module that actually needs rewriting. The
// vendored transformer is a quarter megabyte of bundle that an application
// without a rewrite target never needs to parse, and an application that loads
// targets of only one module type never needs the other matcher.
/** @type {import('./utils').InstrumentationMatcher|undefined} */
let matcherCjs
/** @type {import('./utils').InstrumentationMatcher|undefined} */
let matcherEsm
// Loaded on the first Runtime SCA target, for the same reason.
/** @type {typeof import('./sca')|undefined} */
let scaRewriter

// Published on the application thread when an activated target is evaluated, with its compatibility.
const ORCHESTRION_LOAD_CHANNEL = 'dd-trace:instrumentation:load:orchestrion'

/**
 * Loader hooks hand `file://` URLs to the rewriter while CommonJS and bundler
 * callers pass plain paths. `fileURLToPath` is the only correct conversion: a
 * plain scheme strip leaves Windows paths rooted at `/C:/` and keeps
 * percent-encoded characters undecoded, which breaks version resolution.
 * Rewrite-target paths use forward slashes, including on Windows.
 *
 * @param {string} filename
 */
function normalizeFilename (filename) {
  const path = filename.startsWith('file://') ? fileURLToPath(filename) : filename
  return path.replaceAll('\\', '/')
}

/**
 * @param {import('node:module').ModuleSource} content
 * @param {string} filename
 * @param {string} [format]
 * @param {{ moduleName: string, filePath: string, activate?: boolean, sourceMatch?: string }} [target]
 * @returns {import('node:module').ModuleSource}
 */
function rewrite (content, filename, format, target) {
  if (!content) return content

  try {
    filename = normalizeFilename(filename)
    target ||= getRewriteTarget(filename)
    if (!target) {
      const scaTarget = getScaRewriteTarget(filename)
      if (!scaTarget) return content

      scaRewriter ??= require('./sca')
      return scaRewriter.rewrite(content, filename, format, scaTarget)
    }

    const { moduleName, filePath, activate, sourceMatch } = target
    if (disabled.has(moduleName)) return content

    const version = getVersion(filename, filePath)
    if (!version) return content

    let source
    if (sourceMatch) {
      source = getSourceText(content)
      if (!source.includes(sourceMatch)) return content
    }

    const moduleType = getModuleType(format, source ?? content)
    const isEsm = moduleType === 'esm'
    if (isEsm) {
      source ??= getSourceText(content)
      if (source.includes(ESM_REWRITE_MARKER)) return content
    }

    const transformer = getMatcher(moduleType).getTransformer(moduleName, version, filePath)

    if (!transformer && !activate) return content

    source ??= getSourceText(content)

    if (!transformer) {
      const code = appendPublish(
        source,
        ORCHESTRION_LOAD_CHANNEL,
        { moduleName, version, result: 'unsupported' },
        moduleType
      )
      return isEsm ? code + ESM_REWRITE_MARKER : code
    }

    let { code, map } = transformSource(transformer, source, moduleType)

    if (activate) {
      const result = code === source ? 'matched' : 'rewritten'
      code = appendPublish(code, ORCHESTRION_LOAD_CHANNEL, { moduleName, version, result }, moduleType)
    }

    if (isEsm && (code !== source || map)) code += ESM_REWRITE_MARKER
    return inlineSourceMap(code, map)
  } catch (e) {
    log.error(e)
  }

  return content
}

/**
 * @param {string} dcModule
 * @returns {BundlerRewriter}
 */
function createBundlerRewriter (dcModule) {
  const matcher = createMatcher(dcModule)

  return function rewriteBundled (content, filename, format, target, sourceMap) {
    if (!content) return { code: content, map: sourceMap }

    try {
      filename = normalizeFilename(filename)
      target ||= getRewriteTarget(filename)
      if (!target) return { code: content, map: sourceMap }

      const moduleType = format === 'module' ? 'esm' : 'cjs'
      const { moduleName, filePath, sourceMatch } = target
      const version = getVersion(filename, filePath)
      if (!version) return { code: content, map: sourceMap }

      let matchedSource
      if (sourceMatch) {
        matchedSource = getSourceText(content)
        if (!matchedSource.includes(sourceMatch)) return { code: content, map: sourceMap }
      }

      const transformer = matcher.getTransformer(moduleName, version, filePath)
      if (!transformer) return { code: content, map: sourceMap }

      return transformer.transform(matchedSource ?? getSourceText(content), moduleType, sourceMap)
    } catch (error) {
      log.error(error)
      return { code: content, map: sourceMap }
    }
  }
}

/**
 * @param {'cjs'|'esm'} moduleType
 * @returns {import('./utils').InstrumentationMatcher}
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
 * @returns {import('./utils').InstrumentationMatcher}
 */
function createMatcher (dcModule) {
  const { create } = require('../../../../../vendor/dist/@apm-js-collab/code-transformer')
  const {
    awaitContextCallback,
    configureGraphqlFastPath,
    configureGraphqlJitCompileObject,
    configureGraphqlJitDeferredField,
    configureGraphqlJitExecute,
    configureGraphqlJitRuntime,
    configureGraphqlRootExecution,
    configureMercuriusRequest,
    publishDurableOrchestrationFailure,
    publishGraphqlExecutionContext,
    publishTrpcRequestInfo,
    traceGraphqlExecuteSync,
    traceGraphqlSubscriptionEvent,
    waitForAsyncEnd,
  } = require('./transforms')
  const {
    postgresNativeCopy,
    postgresNativePreparation,
    postgresNativeTransactionEnd,
    postgresQueryAcquire,
    postgresQueryHandlers,
    postgresQueryLifecycle,
    postgresQueryPreparation,
  } = require('./transforms/postgres')
  const { captureRouterLayerMatch, carryRouterLayerMatch } = require('./transforms/router')
  const { traceTediousRequest } = require('./transforms/tedious')

  const matcher = create(instrumentations, dcModule)

  matcher.addTransform('traceTediousRequest', traceTediousRequest)
  matcher.addTransform('awaitContextCallback', awaitContextCallback)
  matcher.addTransform('waitForAsyncEnd', waitForAsyncEnd)
  matcher.addTransform('configureGraphqlFastPath', configureGraphqlFastPath)
  matcher.addTransform('configureGraphqlJitCompileObject', configureGraphqlJitCompileObject)
  matcher.addTransform('configureGraphqlJitDeferredField', configureGraphqlJitDeferredField)
  matcher.addTransform('configureGraphqlJitExecute', configureGraphqlJitExecute)
  matcher.addTransform('configureGraphqlJitRuntime', configureGraphqlJitRuntime)
  matcher.addTransform('configureGraphqlRootExecution', configureGraphqlRootExecution)
  matcher.addTransform('publishGraphqlExecutionContext', publishGraphqlExecutionContext)
  matcher.addTransform('traceGraphqlExecuteSync', traceGraphqlExecuteSync)
  matcher.addTransform('traceGraphqlSubscriptionEvent', traceGraphqlSubscriptionEvent)
  matcher.addTransform('configureMercuriusRequest', configureMercuriusRequest)
  matcher.addTransform('publishDurableOrchestrationFailure', publishDurableOrchestrationFailure)
  matcher.addTransform('postgresNativeCopy', postgresNativeCopy)
  matcher.addTransform('postgresNativePreparation', postgresNativePreparation)
  matcher.addTransform('postgresNativeTransactionEnd', postgresNativeTransactionEnd)
  matcher.addTransform('postgresQueryAcquire', postgresQueryAcquire)
  matcher.addTransform('publishTrpcRequestInfo', publishTrpcRequestInfo)
  matcher.addTransform('postgresQueryHandlers', postgresQueryHandlers)
  matcher.addTransform('postgresQueryLifecycle', postgresQueryLifecycle)
  matcher.addTransform('postgresQueryPreparation', postgresQueryPreparation)
  matcher.addTransform('captureRouterLayerMatch', captureRouterLayerMatch)
  matcher.addTransform('carryRouterLayerMatch', carryRouterLayerMatch)

  return matcher
}

function disable (instrumentation) {
  disabled.add(instrumentation)
}

module.exports = { createBundlerRewriter, disable, rewrite }
