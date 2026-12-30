'use strict'

const fs = require('node:fs')
const { SourceMap } = require('node:module')
const path = require('node:path')
const { fileURLToPath } = require('node:url')

const { channel } = require('dc-polyfill')

const { getValueFromEnvSources } = require('../../dd-trace/src/config/helper')

const sessionStartCh = channel('ci:rstest:session:start')
const sessionFinishCh = channel('ci:rstest:session:finish')
const sessionConfigCh = channel('ci:rstest:session:configuration')
const libraryConfigCh = channel('ci:rstest:library-configuration')
const knownTestsCh = channel('ci:rstest:known-tests')
const modifiedFilesCh = channel('ci:rstest:modified-files')
const testManagementTestsCh = channel('ci:rstest:test-management-tests')
const skippableSuitesCh = channel('ci:rstest:test-suite:skippable')
const itrSkippedSuitesCh = channel('ci:rstest:itr:skipped-suites')
const coverageReportCh = channel('ci:rstest:coverage-report')

const testSuiteStartCh = channel('ci:rstest:test-suite:start')
const testSuiteErrorCh = channel('ci:rstest:test-suite:error')
const testSuiteFinishCh = channel('ci:rstest:test-suite:finish')

const testStartCh = channel('ci:rstest:test:start')
const testFinishTimeCh = channel('ci:rstest:test:finish-time')
const testPassCh = channel('ci:rstest:test:pass')
const testSkipCh = channel('ci:rstest:test:skip')
const testErrorCh = channel('ci:rstest:test:error')

const DD_TRACE_ROOT = path.resolve(__dirname, '..', '..', '..')
const DD_TRACE_REAL_ROOT = realpath(DD_TRACE_ROOT)
const DATADOG_BOOTSTRAP_RELATIVE_PATHS = [
  'register',
  'register.js',
  'register.mjs',
  'loader-hook.mjs',
  'initialize.mjs',
  'init',
  'init.js',
  'ci/init',
  'ci/init.js',
]
const DATADOG_BOOTSTRAPS = new Set(
  DATADOG_BOOTSTRAP_RELATIVE_PATHS.map(relativePath => `dd-trace/${relativePath}`)
)
const DATADOG_BOOTSTRAP_PATHS = new Set()
for (const root of new Set([DD_TRACE_ROOT, DD_TRACE_REAL_ROOT])) {
  for (const relativePath of DATADOG_BOOTSTRAP_RELATIVE_PATHS) {
    DATADOG_BOOTSTRAP_PATHS.add(
      normalizeFilePath(path.resolve(root, relativePath))
    )
  }
}
const NODE_OPTION_FLAGS = new Set([
  '--import',
  '--loader',
  '--experimental-loader',
  '--experimental_loader',
  '--require',
  '-r',
])
const NODE_OPTIONS_QUOTE_RE = /[\s"\\]/
const INLINE_SOURCE_MAP_RE = /\/\/[#@]\s*sourceMappingURL=data:application\/json[^,]*;base64,([^\s]+)/
const RSTEST_TEMP_SEGMENT_RE = /(?:^|[/\\])\.rstest-(?:temp|virtual)(?:[/\\]|$)/
const NODE_MODULES_SEGMENT_RE = /(?:^|[/\\])node_modules(?:[/\\]|$)/

/**
 * Resolves symlinks for a path, falling back to the original path on error.
 *
 * @param {string} filePath
 */
function realpath (filePath) {
  try {
    return fs.realpathSync(filePath)
  } catch {
    return filePath
  }
}

/**
 * Normalizes a file path to forward slashes for cross-platform comparisons.
 *
 * @param {string} filePath
 */
function normalizeFilePath (filePath) {
  const normalized = path.normalize(filePath).replaceAll('\\', '/')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/**
 * Converts a `file://` URL or filesystem path to a normalized filesystem path.
 *
 * @param {string} value
 */
function toFilesystemPath (value) {
  if (typeof value !== 'string' || !value) return ''
  if (value.startsWith('file://')) {
    try {
      return fileURLToPath(value)
    } catch {
      return ''
    }
  }
  return value
}

/**
 * Builds the Datadog test name by joining enclosing `describe` names and the test case name.
 *
 * @param {string} name
 * @param {string[]} [parentNames]
 */
function getRstestTestName (name, parentNames) {
  if (Array.isArray(parentNames) && parentNames.length > 0) {
    return `${parentNames.join(' ')} ${name}`
  }
  return name
}

/**
 * Normalizes a serialized Rstest error into an `Error` object suitable for span error tagging.
 *
 * @param {unknown} rawError
 * @returns {Error|undefined}
 */
function normalizeRstestError (rawError) {
  if (!rawError) return

  if (rawError instanceof Error) {
    return rawError
  }

  if (typeof rawError === 'string') {
    const err = new Error(rawError)
    err.stack = ''
    return err
  }

  if (typeof rawError === 'object') {
    const errObj = /** @type {Record<string, unknown>} */ (rawError)
    const message = typeof errObj.message === 'string'
      ? errObj.message
      : typeof errObj.stack === 'string'
        ? errObj.stack.split('\n')[0]
        : 'Test failed'
    const err = new Error(message)
    err.name = typeof errObj.name === 'string' && errObj.name ? errObj.name : 'Error'
    if (typeof errObj.stack === 'string') {
      err.stack = errObj.stack
    } else if (typeof errObj.fullStack === 'string') {
      err.stack = errObj.fullStack
    } else {
      err.stack = `${err.name}: ${err.message}`
    }
    return err
  }

  return new Error(String(rawError))
}

/**
 * Maps an Rstest `TestResult.status` or `TestFileResult.status` value (supporting both
 * Rstest 0.x `'pass'|'fail'|'skip'|'todo'` and Rstest 1.x `'passed'|'failed'|'skipped'|'todo'`)
 * to a Datadog test status.
 *
 * @param {string|undefined} status
 * @returns {'pass'|'fail'|'skip'}
 */
function mapRstestStatus (status) {
  if (status === 'pass' || status === 'passed') return 'pass'
  if (status === 'fail' || status === 'failed') return 'fail'
  return 'skip'
}

/**
 * Checks whether a spawned module path targets Rstest's test worker entrypoint
 * (`@rstest/core/dist/worker.*`), distinct from `globalSetupWorker` or user services.
 *
 * @param {unknown} filePath
 */
function isRstestWorkerEntry (filePath) {
  const raw = filePath instanceof URL ? filePath.href : filePath
  if (typeof raw !== 'string' || !raw) return false
  const fsPath = toFilesystemPath(raw)
  if (!fsPath) return false
  const normalized = normalizeFilePath(fsPath)
  return /\/@rstest\/core\/dist\/worker\.[cm]?js$/i.test(normalized)
}

/**
 * Checks whether a `NODE_OPTIONS` argument refers to a `dd-trace` bootstrap module.
 *
 * @param {string} value
 */
function isDatadogBootstrapTarget (value) {
  if (!value) return false
  if (DATADOG_BOOTSTRAPS.has(value)) return true

  let fsPath = value
  if (value.startsWith('file://')) {
    try {
      fsPath = fileURLToPath(value)
    } catch {
      return false
    }
  }
  if (!path.isAbsolute(fsPath)) {
    if (!/^\.\.?[/\\]/.test(fsPath)) return false
    fsPath = path.resolve(fsPath)
  }

  const normalized = normalizeFilePath(fsPath)
  if (DATADOG_BOOTSTRAP_PATHS.has(normalized)) return true
  const resolvedReal = realpath(fsPath)
  if (DATADOG_BOOTSTRAP_PATHS.has(normalizeFilePath(resolvedReal))) return true
  if (resolvedReal === fsPath) {
    const parentReal = realpath(path.dirname(fsPath))
    if (parentReal !== path.dirname(fsPath)) {
      return DATADOG_BOOTSTRAP_PATHS.has(normalizeFilePath(path.join(parentReal, path.basename(fsPath))))
    }
  }
  return false
}

/**
 * Splits a `NODE_OPTIONS` string into tokens while respecting double quotes and escapes.
 *
 * @param {string} nodeOptions
 * @returns {string[]}
 */
function tokenizeNodeOptions (nodeOptions) {
  const tokens = []
  let current = ''
  let inQuotes = false
  let hasToken = false

  for (let i = 0; i < nodeOptions.length; i++) {
    const char = nodeOptions[i]
    if (char === '"' && !inQuotes) {
      inQuotes = true
      hasToken = true
      continue
    }
    if (char === '"' && inQuotes) {
      inQuotes = false
      continue
    }
    if (char === '\\' && i + 1 < nodeOptions.length && (inQuotes || nodeOptions[i + 1] === ' ')) {
      i++
      current += nodeOptions[i]
      hasToken = true
      continue
    }
    if (!inQuotes && /\s/.test(char)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += char
    hasToken = true
  }

  if (hasToken) {
    tokens.push(current)
  }
  return tokens
}

/**
 * Formats a `NODE_OPTIONS` token, quoting when needed.
 *
 * @param {string} token
 */
function formatNodeOptionToken (token) {
  if (!NODE_OPTIONS_QUOTE_RE.test(token)) return token
  return `"${token.replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`)}"`
}

/**
 * Removes `dd-trace` preload/import flags from `NODE_OPTIONS` so spawned Rstest workers
 * do not re-load `dd-trace` or `import-in-the-middle`.
 *
 * @param {string|undefined} nodeOptions
 * @returns {string|undefined}
 */
function stripDatadogBootstrapFromNodeOptions (nodeOptions) {
  if (typeof nodeOptions !== 'string' || !nodeOptions.trim()) {
    return nodeOptions
  }

  const tokens = tokenizeNodeOptions(nodeOptions)
  const kept = []
  let modified = false

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (NODE_OPTION_FLAGS.has(token) && i + 1 < tokens.length) {
      if (isDatadogBootstrapTarget(tokens[i + 1])) {
        modified = true
        i++
        continue
      }
      kept.push(token, tokens[i + 1])
      i++
      continue
    }

    const eqIndex = token.indexOf('=')
    if (eqIndex !== -1) {
      const flag = token.slice(0, eqIndex)
      const value = token.slice(eqIndex + 1)
      if (NODE_OPTION_FLAGS.has(flag) && isDatadogBootstrapTarget(value)) {
        modified = true
        continue
      }
    }

    kept.push(token)
  }

  if (!modified) return nodeOptions
  let formatted = ''
  for (let i = 0; i < kept.length; i++) {
    if (i > 0) formatted += ' '
    formatted += formatNodeOptionToken(kept[i])
  }
  return formatted
}

/**
 * Removes `dd-trace` preload/import flags from a Node `execArgv` array.
 *
 * @param {string[]|undefined} execArgv
 * @returns {string[]|undefined}
 */
function stripDatadogBootstrapFromExecArgv (execArgv) {
  if (!Array.isArray(execArgv) || execArgv.length === 0) {
    return execArgv
  }

  const kept = []
  let modified = false

  for (let i = 0; i < execArgv.length; i++) {
    const token = execArgv[i]
    if (typeof token !== 'string') {
      kept.push(token)
      continue
    }
    if (NODE_OPTION_FLAGS.has(token) && i + 1 < execArgv.length) {
      if (isDatadogBootstrapTarget(execArgv[i + 1])) {
        modified = true
        i++
        continue
      }
      kept.push(token, execArgv[i + 1])
      i++
      continue
    }
    const eqIndex = token.indexOf('=')
    if (eqIndex !== -1) {
      const flag = token.slice(0, eqIndex)
      const value = token.slice(eqIndex + 1)
      if (NODE_OPTION_FLAGS.has(flag) && isDatadogBootstrapTarget(value)) {
        modified = true
        continue
      }
    }
    kept.push(token)
  }

  return modified ? kept : execArgv
}

/**
 * Normalizes a Node CLI flag token to its canonical hyphenated flag name without value.
 *
 * @param {string} token
 */
function normalizeNodeFlagName (token) {
  return token.split('=', 1)[0].replaceAll('_', '-')
}

/**
 * Extracts rejected worker-thread flags from a Node `ERR_WORKER_INVALID_EXEC_ARGV` error.
 *
 * @param {unknown} err
 * @returns {{ target: 'nodeOptions' | 'execArgv', flags: string[] } | null}
 */
function parseWorkerInvalidExecArgvError (err) {
  if (
    !err ||
    typeof err !== 'object' ||
    /** @type {{ code?: unknown }} */ (err).code !== 'ERR_WORKER_INVALID_EXEC_ARGV'
  ) {
    return null
  }
  const message = /** @type {{ message?: unknown }} */ (err).message
  if (typeof message !== 'string' || !message) return null

  if (message.includes('NODE_OPTIONS')) {
    const match = /:\s*(-\S+)\s+is not allowed in NODE_OPTIONS/.exec(message)
    if (match) {
      return {
        target: 'nodeOptions',
        flags: [match[1].replace(/=$/, '')],
      }
    }
    return null
  }

  const marker = 'invalid execArgv flags:'
  const markerIdx = message.indexOf(marker)
  if (markerIdx !== -1) {
    const rawFlags = message.slice(markerIdx + marker.length).trim()
    const flags = rawFlags.split(/,\s+(?=-)/).map(s => s.trim()).filter(Boolean)
    if (flags.length > 0) {
      return {
        target: 'execArgv',
        flags,
      }
    }
  }
  return null
}

/**
 * Strips specified flags (and any separate non-flag value token) from a token list.
 *
 * @param {string[]} tokens
 * @param {string[]} rejectedFlags
 * @returns {{ tokens: string[], removed: boolean }}
 */
function stripFlagsFromTokens (tokens, rejectedFlags) {
  if (!Array.isArray(tokens) || tokens.length === 0 || !Array.isArray(rejectedFlags) || rejectedFlags.length === 0) {
    return { tokens, removed: false }
  }
  const badNames = new Set(rejectedFlags.map(normalizeNodeFlagName))
  const kept = []
  let removed = false

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (typeof token === 'string' && badNames.has(normalizeNodeFlagName(token))) {
      removed = true
      if (
        !token.includes('=') &&
        i + 1 < tokens.length &&
        typeof tokens[i + 1] === 'string' &&
        !tokens[i + 1].startsWith('-')
      ) {
        i++
      }
      continue
    }
    kept.push(token)
  }
  return { tokens: kept, removed }
}

/**
 * Removes rejected process-wide flags from a rewritten `NODE_OPTIONS` string for worker threads.
 *
 * @param {string|undefined} nodeOptions
 * @param {string[]} rejectedFlags
 * @returns {{ value: string|undefined, removed: boolean }}
 */
function stripFlagsFromNodeOptions (nodeOptions, rejectedFlags) {
  if (typeof nodeOptions !== 'string' || !nodeOptions.trim()) {
    return { value: nodeOptions, removed: false }
  }
  const { tokens, removed } = stripFlagsFromTokens(tokenizeNodeOptions(nodeOptions), rejectedFlags)
  if (!removed) {
    return { value: nodeOptions, removed: false }
  }
  let formatted = ''
  for (let i = 0; i < tokens.length; i++) {
    if (i > 0) formatted += ' '
    formatted += formatNodeOptionToken(tokens[i])
  }
  return { value: formatted, removed: true }
}

/**
 * Removes rejected process-wide flags from a rewritten `execArgv` array for worker threads.
 *
 * @param {string[]|undefined} execArgv
 * @param {string[]} rejectedFlags
 * @returns {{ value: string[]|undefined, removed: boolean }}
 */
function stripFlagsFromExecArgv (execArgv, rejectedFlags) {
  if (!Array.isArray(execArgv) || execArgv.length === 0) {
    return { value: execArgv, removed: false }
  }
  const { tokens, removed } = stripFlagsFromTokens(execArgv, rejectedFlags)
  return { value: removed ? tokens : execArgv, removed }
}

/**
 * Builds an array of character offsets marking the start of each 0-indexed line in `code`.
 *
 * @param {string} code
 * @returns {number[]}
 */
function buildLineStartOffsets (code) {
  const offsets = [0]
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10) {
      offsets.push(i + 1)
    }
  }
  return offsets
}

/**
 * Converts a character offset in a script to a 0-indexed `{ line, column }` position.
 *
 * @param {number[]} lineOffsets
 * @param {number} offset
 * @returns {{ line: number, column: number }}
 */
function offsetToLineColumn (lineOffsets, offset) {
  let low = 0
  let high = lineOffsets.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (lineOffsets[mid] <= offset) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return { line: low, column: Math.max(0, offset - lineOffsets[low]) }
}

/**
 * Extracts an inline base64 source map from generated JS code, if present.
 *
 * @param {string} code
 * @returns {string|null}
 */
function extractInlineSourceMap (code) {
  const match = INLINE_SOURCE_MAP_RE.exec(code)
  if (!match) return null
  try {
    return Buffer.from(match[1], 'base64').toString('utf8')
  } catch {
    return null
  }
}

/**
 * Checks whether a candidate file path is a real repository source file that should be
 * reported in TIA per-suite code coverage.
 *
 * @param {string} filePath
 * @param {string} repositoryRoot
 * @param {Set<string>} [excludedPaths]
 */
function isRepositorySourceFile (filePath, repositoryRoot, excludedPaths) {
  if (
    !filePath ||
    !repositoryRoot ||
    filePath.startsWith('node:') ||
    filePath.startsWith('webpack://') ||
    filePath.startsWith('rspack://') ||
    NODE_MODULES_SEGMENT_RE.test(filePath) ||
    RSTEST_TEMP_SEGMENT_RE.test(filePath)
  ) {
    return false
  }
  const absolutePath = path.isAbsolute(filePath) ? filePath : path.resolve(repositoryRoot, filePath)
  const normalizedAbs = normalizeFilePath(absolutePath)
  if (excludedPaths?.has(normalizedAbs)) {
    return false
  }
  const relative = path.relative(repositoryRoot, absolutePath)
  return Boolean(relative && !relative.startsWith('..') && !path.isAbsolute(relative))
}

/**
 * Checks whether `filePath` lies inside `rootDir`.
 *
 * @param {string} filePath
 * @param {string} rootDir
 */
function isPathWithinRoot (filePath, rootDir) {
  if (!filePath || !rootDir) return false
  const relative = path.relative(rootDir, filePath)
  return Boolean(relative && !relative.startsWith('..') && !path.isAbsolute(relative))
}

/**
 * Strips known bundler/file URL schemes and query strings from a source-map path segment.
 *
 * @param {string} rawPath
 * @returns {{ value: string, hasScheme: boolean, isBundlerScheme: boolean, hasNamespace: boolean }}
 */
function stripSourceMapScheme (rawPath) {
  let cleaned = rawPath
  let hasScheme = false
  let isBundlerScheme = false
  let hasNamespace = false
  if (cleaned.startsWith('file://')) {
    cleaned = toFilesystemPath(cleaned)
    hasScheme = true
  } else {
    const bundlerPrefix = /^(?:webpack|rspack):\/\/(@[^/]+\/[^/]+(?=\/(?:\.\.?\/|\/))|[^/]*)\//.exec(cleaned)
    if (bundlerPrefix) {
      cleaned = cleaned.slice(bundlerPrefix[0].length)
      hasScheme = true
      isBundlerScheme = true
      hasNamespace = bundlerPrefix[1].length > 0
    }
  }
  const queryIndex = cleaned.indexOf('?')
  if (queryIndex !== -1) {
    cleaned = cleaned.slice(0, queryIndex)
  }
  return { value: cleaned, hasScheme, isBundlerScheme, hasNamespace }
}

/**
 * Resolves a source-map `originalSource` entry (honoring optional `sourceRoot` and owning
 * bundler `compilerContext`) to an absolute path on disk.
 *
 * @param {string} originalSource
 * @param {string} mapDir
 * @param {string} repositoryRoot
 * @param {string} [sourceRoot]
 * @param {string} [compilerContext]
 */
function resolveSourceMapOriginalPath (originalSource, mapDir, repositoryRoot, sourceRoot, compilerContext) {
  if (!originalSource) return ''
  const { value: cleaned, hasScheme, isBundlerScheme, hasNamespace } = stripSourceMapScheme(originalSource)
  if (!cleaned) return ''
  if (path.isAbsolute(cleaned)) return path.normalize(cleaned)

  if (isBundlerScheme) {
    const contextDir = compilerContext || repositoryRoot
    if (hasNamespace) {
      return path.resolve(contextDir || mapDir, cleaned)
    }
    if (cleaned.startsWith('./') && contextDir) {
      return path.resolve(contextDir, cleaned)
    }
    if (compilerContext) {
      const fromContext = path.resolve(compilerContext, cleaned)
      if (!mapDir || isPathWithinRoot(fromContext, repositoryRoot)) {
        return fromContext
      }
    }
    return path.resolve(mapDir || repositoryRoot, cleaned)
  }

  const baseDir = mapDir || repositoryRoot
  if (!hasScheme && typeof sourceRoot === 'string' && sourceRoot) {
    const { value: cleanedRoot } = stripSourceMapScheme(sourceRoot)
    if (cleanedRoot) {
      return path.isAbsolute(cleanedRoot)
        ? path.resolve(cleanedRoot, cleaned)
        : path.resolve(baseDir, cleanedRoot, cleaned)
    }
  }
  return path.resolve(baseDir, cleaned)
}

/**
 * @typedef {{
 *   code: string,
 *   rawMap: string,
 *   mapDir: string,
 *   compilerContext?: string,
 *   sourceRoot?: string,
 *   lineOffsets?: number[],
 *   sourceMap?: SourceMap | null,
 * }} BundleAssetEntry
 */

/**
 * Looks up registered source files for `testFilePath` within a pair of scoped/unscoped maps.
 *
 * @param {Map<string, Set<string>>} scopedMap
 * @param {Map<string, Set<string>>} unscopedMap
 * @param {string} key
 * @param {string} realKey
 * @param {string[]} scopes
 * @returns {string[]}
 */
function lookupEntrySources (scopedMap, unscopedMap, key, realKey, scopes) {
  for (const scopeKey of scopes) {
    const scoped = scopedMap.get(`${scopeKey}\0${key}`) ||
      scopedMap.get(`${scopeKey}\0${realKey}`)
    if (scoped) {
      return [...scoped]
    }
  }

  const unscoped = unscopedMap.get(key) || unscopedMap.get(realKey)
  if (unscoped) {
    return [...unscoped]
  }

  if (scopes.length === 0 && scopedMap.size > 0) {
    const suffix = `\0${key}`
    const realSuffix = `\0${realKey}`
    const merged = new Set()
    for (const [entryKey, sources] of scopedMap) {
      if (entryKey.endsWith(suffix) || entryKey.endsWith(realSuffix)) {
        for (const file of sources) {
          merged.add(file)
        }
      }
    }
    return [...merged]
  }

  return []
}

/**
 * Creates a cache that maps compiled Rstest bundle chunks + V8 executed offsets back to
 * original repository source files using `node:module`'s `SourceMap`.
 *
 * @param {string} repositoryRoot
 * @param {Set<string>} [excludedPaths]
 */
function createSourceMapCoverageResolver (repositoryRoot, excludedPaths) {
  /** @type {Map<string, BundleAssetEntry>} */
  const bundleAssets = new Map()
  /** @type {Map<string, Set<string>>} */
  const staticSourcesByTestFile = new Map()
  /** @type {Map<string, Set<string>>} */
  const staticSourcesByScopedEntry = new Map()
  /** @type {Map<string, Set<string>>} */
  const asyncSourcesByTestFile = new Map()
  /** @type {Map<string, Set<string>>} */
  const asyncSourcesByScopedEntry = new Map()

  /**
   * Registers a compiled JS asset and its source map from Rspack compilation stats.
   *
   * @param {string} distPath
   * @param {string} code
   * @param {string|null} rawMap
   * @param {string} [compilerContext]
   */
  function registerAsset (distPath, code, rawMap, compilerContext) {
    if (!distPath || typeof code !== 'string') return
    const effectiveRawMap = rawMap || extractInlineSourceMap(code)
    if (!effectiveRawMap) return
    bundleAssets.set(normalizeFilePath(distPath), {
      code,
      rawMap: effectiveRawMap,
      mapDir: path.dirname(distPath),
      compilerContext: typeof compilerContext === 'string' && compilerContext ? compilerContext : undefined,
    })
  }

  /**
   * Extracts repository source file paths referenced by `assetDistPaths` into `sources`.
   *
   * @param {string[]} assetDistPaths
   * @param {Set<string>} sources
   */
  function collectAssetSources (assetDistPaths, sources) {
    for (const distPath of assetDistPaths) {
      const asset = bundleAssets.get(normalizeFilePath(distPath))
      if (!asset) continue
      try {
        const parsed = JSON.parse(asset.rawMap)
        const sourceRoot = typeof parsed.sourceRoot === 'string' ? parsed.sourceRoot : ''
        if (Array.isArray(parsed.sources)) {
          for (const originalSource of parsed.sources) {
            const resolved = resolveSourceMapOriginalPath(
              originalSource,
              asset.mapDir,
              repositoryRoot,
              sourceRoot,
              asset.compilerContext
            )
            if (isRepositorySourceFile(resolved, repositoryRoot, excludedPaths)) {
              sources.add(resolved)
            }
          }
        }
      } catch {}
    }
  }

  /**
   * Records static repository source files referenced by a test or setup entrypoint's compiled
   * assets. Scoped by build environment / project when available so projects compiling the same
   * setup or test file with different dependencies keep isolated static coverage. Eager initial
   * chunks and lazy async chunks are stored separately so runtime V8 coverage can include eager
   * module-init files without attributing unexecuted dynamic `import()` chunks.
   *
   * @param {string} testFilePath
   * @param {string[]} assetDistPaths
   * @param {string} [scope]
   * @param {string[]} [asyncDistPaths]
   */
  function registerEntryAssets (testFilePath, assetDistPaths, scope, asyncDistPaths) {
    if (!testFilePath || !Array.isArray(assetDistPaths)) return
    const key = normalizeFilePath(testFilePath)
    const realKey = normalizeFilePath(realpath(testFilePath))
    const scopeKey = typeof scope === 'string' && scope ? scope : ''
    const primaryKey = scopeKey ? `${scopeKey}\0${key}` : key
    const secondaryKey = scopeKey ? `${scopeKey}\0${realKey}` : realKey

    const registerInto = (targetMap, paths) => {
      let sources = targetMap.get(primaryKey)
      if (!sources) {
        sources = new Set()
        targetMap.set(primaryKey, sources)
      }
      if (secondaryKey !== primaryKey && !targetMap.has(secondaryKey)) {
        targetMap.set(secondaryKey, sources)
      }
      collectAssetSources(paths, sources)
    }

    registerInto(scopeKey ? staticSourcesByScopedEntry : staticSourcesByTestFile, assetDistPaths)
    registerInto(
      scopeKey ? asyncSourcesByScopedEntry : asyncSourcesByTestFile,
      Array.isArray(asyncDistPaths) ? asyncDistPaths : []
    )
  }

  /**
   * Returns static repository source files recorded for a test or setup entrypoint.
   * When `scope` (or an ordered fallback list of scopes) is provided, looks up only those
   * scopes before falling back to unscoped registrations (never another project's scope).
   * Pass `{ includeAsync: false }` when runtime V8 coverage is available so unexecuted lazy
   * async chunks are omitted while eager module-initialization sources are preserved.
   *
   * @param {string} testFilePath
   * @param {string | string[]} [scope]
   * @param {{ includeAsync?: boolean }} [options]
   * @returns {string[]}
   */
  function getStaticEntryFiles (testFilePath, scope, options = {}) {
    if (!testFilePath) return []
    const { includeAsync = true } = options
    const key = normalizeFilePath(testFilePath)
    const realKey = normalizeFilePath(realpath(testFilePath))
    const scopes = Array.isArray(scope)
      ? scope.filter(s => typeof s === 'string' && s)
      : (typeof scope === 'string' && scope ? [scope] : [])

    const initialFiles = lookupEntrySources(
      staticSourcesByScopedEntry,
      staticSourcesByTestFile,
      key,
      realKey,
      scopes
    )
    if (!includeAsync) {
      return initialFiles
    }
    const asyncFiles = lookupEntrySources(
      asyncSourcesByScopedEntry,
      asyncSourcesByTestFile,
      key,
      realKey,
      scopes
    )
    if (asyncFiles.length === 0) {
      return initialFiles
    }
    return [...new Set([...initialFiles, ...asyncFiles])]
  }

  /**
   * Resolves V8 per-file coverage records emitted by `ci/rstest-setup.mjs` into
   * absolute repository source file paths.
   *
   * @param {Array<{ url: string, offsets?: number[] }> | undefined} rawEntries
   * @returns {string[]}
   */
  function resolveCoverageEntries (rawEntries) {
    if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
      return []
    }

    const coveredFiles = new Set()

    for (const entry of rawEntries) {
      if (!entry || typeof entry.url !== 'string') continue
      const fsPath = toFilesystemPath(entry.url)
      if (!fsPath) continue

      const normalizedPath = normalizeFilePath(fsPath)
      const asset = bundleAssets.get(normalizedPath)

      if (!asset) {
        if (isRepositorySourceFile(fsPath, repositoryRoot, excludedPaths)) {
          coveredFiles.add(path.normalize(fsPath))
        }
        continue
      }

      if (asset.sourceMap === undefined) {
        try {
          const parsed = JSON.parse(asset.rawMap)
          asset.sourceRoot = typeof parsed.sourceRoot === 'string' ? parsed.sourceRoot : ''
          asset.sourceMap = new SourceMap(parsed)
          asset.lineOffsets = buildLineStartOffsets(asset.code)
        } catch {
          asset.sourceMap = null
        }
      }

      if (!asset.sourceMap || !asset.lineOffsets) continue

      const offsets = Array.isArray(entry.offsets) ? entry.offsets : []
      for (const offset of offsets) {
        if (typeof offset !== 'number' || offset < 0) continue
        const { line, column } = offsetToLineColumn(asset.lineOffsets, offset)
        const mapping = asset.sourceMap.findEntry(line, column)
        const originalSource = mapping?.originalSource
        if (!originalSource) continue
        const resolved = resolveSourceMapOriginalPath(
          originalSource,
          asset.mapDir,
          repositoryRoot,
          asset.sourceRoot,
          asset.compilerContext
        )
        if (isRepositorySourceFile(resolved, repositoryRoot, excludedPaths)) {
          coveredFiles.add(resolved)
        }
      }
    }

    return [...coveredFiles]
  }

  return {
    getStaticEntryFiles,
    registerAsset,
    registerEntryAssets,
    resolveCoverageEntries,
  }
}

/**
 * Resolves the `test.command` string for an Rstest run.
 */
function getRstestCommand () {
  const argv = process.argv.slice(2)
  if (argv.length > 0) {
    return `rstest ${argv.join(' ')}`
  }
  return 'rstest run'
}

/**
 * Finds the matching closing delimiter (`)` or `}`) starting at `openIdx`, respecting nesting.
 *
 * @param {string} str
 * @param {number} openIdx
 * @param {string} openChar
 * @param {string} closeChar
 */
function findMatchingDelimiter (str, openIdx, openChar, closeChar) {
  let depth = 0
  let i = openIdx
  while (i < str.length) {
    const ch = str[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === openChar) depth++
    else if (ch === closeChar) {
      depth--
      if (depth === 0) return i
    }
    i++
  }
  return -1
}

/**
 * Splits a pattern body on top-level separator characters (`|` or `,`), respecting nested groups.
 *
 * @param {string} body
 * @param {string} sep
 * @returns {string[]}
 */
function splitTopLevel (body, sep) {
  const parts = []
  let depthParen = 0
  let depthBrace = 0
  let inBracket = false
  let start = 0
  let i = 0
  while (i < body.length) {
    const ch = body[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (inBracket) {
      if (ch === ']') inBracket = false
      i++
      continue
    }
    if (ch === '[') inBracket = true
    else if (ch === '(') depthParen++
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1)
    else if (ch === '{') depthBrace++
    else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1)
    else if (ch === sep && depthParen === 0 && depthBrace === 0) {
      parts.push(body.slice(start, i))
      start = i + 1
    }
    i++
  }
  parts.push(body.slice(start))
  return parts
}

/**
 * Compiles a glob sub-expression into a regex source string (without `^`/`$`).
 * Supports `**`, `*`, `?`, `{a,b}`, `[abc]` / `[!abc]`, and extglobs `?(...)`, `+(...)`, `*(...)`, `@(...)`.
 *
 * @param {string} expr
 */
function compileGlobSegment (expr) {
  let out = ''
  let i = 0
  while (i < expr.length) {
    const ch = expr[i]
    if (ch === '\\' && i + 1 < expr.length) {
      const next = expr[i + 1]
      out += /[.+^$()|[\]\\*?{}]/.test(next) ? `\\${next}` : next
      i += 2
      continue
    }
    if ((ch === '?' || ch === '+' || ch === '*' || ch === '@') && expr[i + 1] === '(') {
      const closeIdx = findMatchingDelimiter(expr, i + 1, '(', ')')
      if (closeIdx !== -1) {
        const inner = expr.slice(i + 2, closeIdx)
        const alts = splitTopLevel(inner, '|').map(compileGlobSegment)
        const quantifier = ch === '@' ? '' : ch
        out += `(?:${alts.join('|')})${quantifier}`
        i = closeIdx + 1
        continue
      }
    }
    if (ch === '*') {
      if (expr[i + 1] === '*') {
        if (expr[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 3
        } else {
          out += '.*'
          i += 2
        }
      } else {
        out += '[^/]*'
        i++
      }
    } else if (ch === '?') {
      out += '[^/]'
      i++
    } else if (ch === '[') {
      const closeIdx = expr.indexOf(']', i + 1)
      if (closeIdx === -1) {
        out += String.raw`\[`
        i++
      } else {
        let body = expr.slice(i + 1, closeIdx)
        if (body.startsWith('!') || body.startsWith('^')) {
          body = `^${body.slice(1)}`
        }
        out += `[${body}]`
        i = closeIdx + 1
      }
    } else if (ch === '{') {
      const closeIdx = findMatchingDelimiter(expr, i, '{', '}')
      if (closeIdx === -1) {
        out += String.raw`\{`
        i++
      } else {
        const inner = expr.slice(i + 1, closeIdx)
        const rawParts = splitTopLevel(inner, ',')
        if (rawParts.length <= 1) {
          out += String.raw`\{` + compileGlobSegment(inner) + String.raw`\}`
        } else {
          const alts = rawParts.map(compileGlobSegment)
          out += `(?:${alts.join('|')})`
        }
        i = closeIdx + 1
      }
    } else if (/[.+^$()|[\]\\]/.test(ch)) {
      out += `\\${ch}`
      i++
    } else {
      out += ch
      i++
    }
  }
  return out
}

/**
 * Converts a glob pattern (including Rstest's default extglob/character-class include patterns
 * such as `**\/*.{test,spec}.?(c|m)[jt]s?(x)`) into a `RegExp`.
 *
 * @param {string} pattern
 * @returns {RegExp}
 */
function globPatternToRegExp (pattern) {
  const normalized = pattern.replace(/^\.\//, '')
  return new RegExp(`^${compileGlobSegment(normalized)}$`)
}

/**
 * Checks whether debug logging is enabled via Datadog configuration.
 */
function isDebugEnabled () {
  return Boolean(
    getValueFromEnvSources('DD_TRACE_DEBUG') ||
    getValueFromEnvSources('DD_TRACE_LOG_LEVEL', true) === 'debug'
  )
}

module.exports = {
  coverageReportCh,
  createSourceMapCoverageResolver,
  getRstestCommand,
  getRstestTestName,
  globPatternToRegExp,
  isDebugEnabled,
  isRepositorySourceFile,
  isRstestWorkerEntry,
  itrSkippedSuitesCh,
  knownTestsCh,
  libraryConfigCh,
  mapRstestStatus,
  modifiedFilesCh,
  normalizeFilePath,
  normalizeRstestError,
  parseWorkerInvalidExecArgvError,
  realpath,
  sessionConfigCh,
  sessionFinishCh,
  sessionStartCh,
  skippableSuitesCh,
  stripDatadogBootstrapFromExecArgv,
  stripDatadogBootstrapFromNodeOptions,
  stripFlagsFromExecArgv,
  stripFlagsFromNodeOptions,
  testErrorCh,
  testFinishTimeCh,
  testManagementTestsCh,
  testPassCh,
  testSkipCh,
  testStartCh,
  testSuiteErrorCh,
  testSuiteFinishCh,
  testSuiteStartCh,
  toFilesystemPath,
}
