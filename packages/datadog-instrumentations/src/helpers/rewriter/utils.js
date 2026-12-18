'use strict'

/* eslint n/no-unsupported-features/node-builtins: ['error', {
  ignores: ['process.features.require_module']
}] */

const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { compileFunction } = require('node:vm')

/**
 * @typedef {object} InstrumentationMatcher
 * @property {(name: string, transform: Function) => void} addTransform
 * @property {(moduleName: string, version: string|undefined, filePath: string) => Transformer|undefined} getTransformer
 *
 * @typedef {object} Transformer
 * @property {(source: string, moduleType: 'cjs'|'esm', sourceMap?: string|object) =>
 *   { code: string, map?: string|object }} transform
 */

/**
 * @type {Record<string, string>} map of module base name to version
 */
const moduleVersions = {}

// Keep the marker split: source-map scanners can read a contiguous token in
// string literals as this file's own inline map.
// eslint-disable-next-line unicorn/no-useless-concat -- Keep the source-map marker non-contiguous.
const SOURCE_MAP_PREFIX = '//# sourceMapping' + 'URL=data:application/json;base64,'
// A required ESM file can also reach _compile, and async hooks run in a separate
// thread. Keep the rewrite marker with the source rather than in a URL cache.
const ESM_REWRITE_MARKER = '\n/* dd-trace:orchestrion-rewritten */\n'
const COMMONJS_WRAPPER_PARAMETERS = ['exports', 'require', 'module', '__filename', '__dirname']
const ESM_SYNTAX_HINT = /\b(?:import|export)\b/

/**
 * require() gives untyped `.js` files no format, and Node.js loads them as ESM when they don't compile as CommonJS.
 *
 * @param {string|undefined} format
 * @param {import('node:module').ModuleSource} content
 */
function getModuleType (format, content) {
  if (format === 'module') return 'esm'
  // Without require(esm), Node.js can't load such a file as ESM anyway.
  if (format !== undefined || !('require_module' in process.features) || !process.features.require_module) return 'cjs'

  const source = getSourceText(content)
  if (!ESM_SYNTAX_HINT.test(source)) return 'cjs'

  try {
    compileFunction(source, COMMONJS_WRAPPER_PARAMETERS)
  } catch (error) {
    if (error instanceof SyntaxError) return 'esm'
    throw error
  }

  return 'cjs'
}

/**
 * @param {Transformer} transformer
 * @param {string} source
 * @param {'cjs'|'esm'} moduleType
 * @returns {{ code: string, map?: string|object }}
 */
function transformSource (transformer, source, moduleType) {
  // TODO: pass existing sourcemap as input for remapping
  let { code, map } = transformer.transform(source, moduleType)

  if (source.startsWith('#!') && !code.startsWith('#!')) {
    // A shebang must be the entire first line, and JavaScript recognizes
    // exactly four line terminators: \n, \r, \u2028 (line separator), and
    // \u2029 (paragraph separator). Any of the four can end the shebang line.
    const shebangEnd = source.search(/[\r\n\u2028\u2029]/)
    code = (shebangEnd === -1 ? source : source.slice(0, shebangEnd)) + '\n' + code
    map = shiftSourceMapLine(map)
  }

  return { code, map }
}

/**
 * @param {string} code
 * @param {string|object|undefined} map
 */
function inlineSourceMap (code, map) {
  if (!map) return code

  const inlineMap = Buffer.from(typeof map === 'string' ? map : JSON.stringify(map)).toString('base64')

  return code + '\n' + SOURCE_MAP_PREFIX + inlineMap
}

/**
 * `dc-polyfill` is referenced from injected `require()` (CJS) and `import`
 * (ESM) statements that the transformer splices into the rewritten module.
 * `require()` accepts an absolute filesystem path; the ESM resolver rejects it
 * with `ERR_INVALID_MODULE_SPECIFIER` and needs a `file://` URL instead. Each
 * matcher therefore hands the transformer the form that is valid for the
 * module type it is rewriting.
 *
 * @param {'cjs'|'esm'} moduleType
 * @returns {string|undefined} `undefined` when `dc-polyfill` cannot be resolved
 */
function getDcPolyfillSpecifier (moduleType) {
  try {
    const resolved = require.resolve('dc-polyfill')

    return moduleType === 'esm' ? pathToFileURL(resolved).href : resolved.replaceAll('\\', '/')
  } catch {
    // The `dc-polyfill` module is unavailable for some reason (like bundling).
    // Let's just keep the default of using `diagnostics-channel` as a fallback
    // which works for most Node versions.
  }
}

/** @typedef {{ buffer: ArrayBuffer | SharedArrayBuffer, byteLength: number, byteOffset: number }} BufferView */

/**
 * Convert the source representations accepted by Node.js loader hooks to text.
 *
 * @param {string | ArrayBuffer | BufferView} source
 */
function getSourceText (source) {
  if (typeof source === 'string') return source
  if (ArrayBuffer.isView(source)) {
    return Buffer.from(source.buffer, source.byteOffset, source.byteLength).toString('utf8')
  }
  return Buffer.from(source).toString('utf8')
}

/**
 * Publish on the application thread when the module is evaluated, since loader workers cannot reach its channels.
 *
 * @param {string} source
 * @param {string} channelName
 * @param {object} payload
 * @param {'cjs'|'esm'} moduleType
 */
function appendPublish (source, channelName, payload, moduleType) {
  const dcModule = JSON.stringify(getDcPolyfillSpecifier(moduleType) ?? 'diagnostics_channel')
  const channel = `'${channelName}'`
  const message = JSON.stringify(payload)

  if (moduleType === 'esm') {
    let binding = 'ddTraceOrchestrionDc'
    let suffix = 0
    while (source.includes(binding)) binding = `ddTraceOrchestrionDc${++suffix}`

    return `${source}\n;import ${binding} from ${dcModule};${binding}.channel(${channel}).publish(${message});`
  }

  return `${source}\n;require(${dcModule}).channel(${channel}).publish(${message});`
}

/**
 * Account for a shebang restored ahead of the generated program. The transformer already maps original positions
 * past the input shebang, so only the generated side needs an additional empty line.
 *
 * @param {string|object|undefined} map
 */
function shiftSourceMapLine (map) {
  if (!map) return map
  const sourceMap = typeof map === 'string' ? JSON.parse(map) : map
  const shifted = { ...sourceMap, mappings: `;${sourceMap.mappings}` }
  return typeof map === 'string' ? JSON.stringify(shifted) : shifted
}

function getVersion (filename, filePath) {
  const [basename] = filename.split(filePath)

  if (!moduleVersions[basename]) {
    try {
      const pkg = JSON.parse(readFileSync(
        join(basename, 'package.json'), 'utf8'
      ))

      moduleVersions[basename] = pkg.version
    } catch {}
  }

  return moduleVersions[basename]
}

module.exports = {
  ESM_REWRITE_MARKER,
  appendPublish,
  getDcPolyfillSpecifier,
  getModuleType,
  getSourceText,
  getVersion,
  inlineSourceMap,
  transformSource,
}
