'use strict'

// Turns the source of a module into instrumented source: which files are the repository's, the parser, source
// maps, and the cache of instrumented code that the processes of a run share. It loads nothing else of the tracer,
// so a thread that only instruments code for another (see instrument-pool.js) starts quickly. The modules that
// instrument code (./instrument, ./original-positions and ./source-map) are loaded when a process first
// instruments code: a process that runs only code instrumented elsewhere, like a Vitest worker, never needs them.

const { createHash } = require('node:crypto')
const {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} = require('node:fs')
const { basename, dirname, join, resolve, sep } = require('node:path')
const { threadId } = require('node:worker_threads')

const { COLLECTOR_LOOKUP } = require('./collector')

const hrtime = process.hrtime.bigint
const now = Date.now

/** The directory in a cache directory that holds instrumented code. */
const CACHE_NAME = 'dd-trace-line-coverage'

/**
 * How long other processes wait for the process that locked a cache entry to write it. When it takes longer, or
 * dies, each instruments the code itself.
 */
const CACHE_LOCK_TIMEOUT_MS = 2000
const CACHE_LOCK_TIMEOUT_NS = BigInt(CACHE_LOCK_TIMEOUT_MS) * 1_000_000n

/**
 * What the process that loads this module provides: where debug messages go, and napi-rs's variable that names a
 * native library to load in place of the platform's package. A thread that only instruments code loads none of the
 * tracer's configuration or logging, so this module reads neither itself.
 */
const host = {
  /** @type {(format: string, ...args: unknown[]) => void} */
  debug () {},
  /** @type {string | undefined} */
  nativeLibraryPath: undefined,
}

/**
 * @param {{ debug: (format: string, ...args: unknown[]) => void, nativeLibraryPath: string | undefined }} settings
 */
function configure ({ debug, nativeLibraryPath }) {
  host.debug = debug
  host.nativeLibraryPath = nativeLibraryPath
}

let rootPrefix = ''
/** @type {Map<string, boolean>} shouldInstrument's answer for each filename, for the current root */
const shouldInstrumentByFilename = new Map()
/** @type {Map<string, string | null>} the real path of each directory, null where realpathSync throws */
const realDirectoryByDirectory = new Map()
const stats = {
  files: 0,
  instrumentNs: 0n,
  failures: 0,
  bytesIn: 0,
  bytesOut: 0,
  cacheHits: 0,
  cacheWrites: 0,
  // Times this thread found a cache entry locked by another, and how long it waited.
  cacheWaits: 0,
  cacheWaitNs: 0n,
}

/** @type {Map<string, { code: string, instrumented: string }>} */
const instrumentedByFilename = new Map()

/** Keys of code instrumented for this thread only. */
let nextModuleKey = 0

/** @type {string | null | undefined} what cached code depends on besides its input; null without a cache */
let cacheSalt
let isOxcInCacheSalt = false

/** @type {Set<string>} cache directories known to exist */
const cacheDirectories = new Set()

/** @type {Int32Array | undefined} what a thread that waits for a cache entry sleeps on */
let sleepCell

/**
 * Where code that no framework caches is kept, for the other processes of a run and for later runs:
 * the repository's `node_modules/.cache`, where other tools keep theirs. Undefined when the repository
 * has no `node_modules`.
 *
 * @type {string | undefined}
 */
let defaultCacheDirectory

/** @type {string | undefined} the root `setRoot` was last called with */
let rootSet

/**
 * @typedef {(code: string, options: { sourceType: string, preserveParens: boolean, lang?: string }) => object}
 *   OxcParse returns an ESTree Program, and throws on a syntax error
 */

/** @type {OxcParse | null | undefined} */
let oxcParse

/** @type {'oxc-binding' | 'oxc-parser' | 'meriyah' | undefined} */
let parserInUse

/**
 * @returns {string | undefined} the directory to keep instrumented code in when the framework has no
 *   cache of its own
 */
function getDefaultCacheDirectory () {
  return defaultCacheDirectory
}

/**
 * Whether `filename` is a file of the repository: under the root, outside `node_modules` and
 * outside directories whose name starts with a dot.
 *
 * Jest asks for every module that each test file loads, so the answer is kept per filename.
 *
 * @param {string} filename an absolute path
 */
function shouldInstrument (filename) {
  let result = shouldInstrumentByFilename.get(filename)
  if (result === undefined) {
    result = isRepositoryPath(filename)
    shouldInstrumentByFilename.set(filename, result)
  }
  return result
}

/**
 * @param {string} filename an absolute path
 */
function isRepositoryPath (filename) {
  if (!filename.startsWith(rootPrefix)) return false
  const parts = filename.slice(rootPrefix.length).split(sep)
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === 'node_modules' || (i < parts.length - 1 && parts[i].startsWith('.'))) return false
  }
  return true
}

/**
 * @param {string} filename an absolute path, which may go through symbolic links
 * @returns {string | undefined} the real path, when it is a file of the repository
 */
function getRepositoryFile (filename) {
  const real = getRealPath(filename)
  return shouldInstrument(real) ? real : undefined
}

/**
 * What `realpathSync` returns for `filename`, or the absolute path when that throws. `realpathSync` checks every
 * directory of a path, one lstat each, for every source of every file. As Node does for the paths of modules, a
 * directory's real path is found once per process, and each file costs one lstat.
 *
 * @param {string} filename
 */
function getRealPath (filename) {
  const absolute = resolve(filename)
  const directory = dirname(absolute)
  let realDirectory = realDirectoryByDirectory.get(directory)
  if (realDirectory === undefined) {
    try {
      realDirectory = realpathSync(directory)
    } catch {
      realDirectory = null
    }
    realDirectoryByDirectory.set(directory, realDirectory)
  }
  if (realDirectory !== null) {
    try {
      if (lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink() === false) {
        const name = basename(absolute)
        return realDirectory.endsWith(sep) ? realDirectory + name : realDirectory + sep + name
      }
    } catch {}
  }
  try {
    return realpathSync(filename)
  } catch {
    return absolute
  }
}

/** @returns {OxcParse | null} null when oxc-parser cannot be loaded */
function getOxcParse () {
  if (oxcParse === undefined) {
    const parseWithBinding = loadOxcBinding()
    oxcParse = parseWithBinding ?? loadOxcPackage() ?? null
    if (parseWithBinding) {
      parserInUse = 'oxc-binding'
    } else {
      parserInUse = oxcParse ? 'oxc-parser' : 'meriyah'
    }
    // What meriyah parses instead is not cached under a salt that names oxc.
    if (oxcParse === null && isOxcInCacheSalt) cacheSalt = null
  }
  return oxcParse
}

/**
 * The parser this process instruments with, or 'none' while it has parsed nothing, as when every module it ran
 * came from the cache. Coverage records carry it so a run can tell a fallback parser from the native binding.
 */
function getParserInUse () {
  return parserInUse ?? 'none'
}

/**
 * oxc-parser's own entry is an ES module that also loads its visitor and raw transfer support. In a
 * process that instruments a few files, loading it costs more than the parsing, and twice what
 * loading the native binding it picks costs. The binding parses on its own.
 *
 * @returns {OxcParse | undefined} undefined where the binding cannot be picked as oxc-parser picks it
 */
function loadOxcBinding () {
  const target = getOxcBindingTarget()
  if (target === undefined) return
  let binding
  try {
    const oxcDirectory = dirname(require.resolve('oxc-parser/package.json'))
    binding = require(require.resolve(`@oxc-parser/binding-${target}`, { paths: [oxcDirectory] }))
  } catch {
    return
  }
  const parseWithBinding = (code, options) => {
    const { program, errors } = binding.parseSync('index.js', code, options)
    if (errors.length > 0) throw new Error(errors[0].message)
    // The JSON leaves out the values of BigInt and RegExp literals, which instrumenting does not read.
    return JSON.parse(program).node
  }
  // The binding is not oxc-parser's API: a release that changes what it returns gets the package.
  try {
    if (parseWithBinding('0', { sourceType: 'commonjs', preserveParens: false }).type === 'Program') {
      return parseWithBinding
    }
  } catch {}
}

/**
 * @returns {string | undefined} the platform part of the name of oxc-parser's binding package, where
 *   oxc-parser picks it from the platform alone
 */
function getOxcBindingTarget () {
  const { platform, arch } = process
  if (arch !== 'x64' && arch !== 'arm64') return
  if (host.nativeLibraryPath) return
  if (platform === 'darwin') return `darwin-${arch}`
  if (platform !== 'linux') return
  // How oxc-parser tells musl from glibc first.
  let ldd
  try {
    ldd = readFileSync('/usr/bin/ldd', 'utf8')
  } catch {
    return
  }
  return `linux-${arch}-${ldd.includes('musl') ? 'musl' : 'gnu'}`
}

/** @returns {OxcParse | undefined} */
function loadOxcPackage () {
  let oxc
  try {
    oxc = require('oxc-parser')
  } catch {
    return
  }
  return (code, options) => {
    const { program, errors } = oxc.parseSync('index.js', code, options)
    if (errors.length > 0) throw new Error(errors[0].message)
    return program
  }
}

/**
 * @param {import('./source-map').PositionMapper} mapper
 * @param {unknown} sourcesContent the source map's texts of its sources
 * @param {OxcParse} parseWithOxc
 * @returns {NonNullable<import('./instrument').InstrumentOptions['isSourceInitialiser']>}
 */
function createSourceInitialiserCheck (mapper, sourcesContent, parseWithOxc) {
  const { createPositionTable, isOriginalInitialiser } = require('./original-positions')
  /** @type {import('./original-positions').ParseOriginal} */
  const parseOriginal = (code, lang, sourceType) => parseWithOxc(code, { lang, sourceType, preserveParens: false })
  const contents = Array.isArray(sourcesContent) ? sourcesContent : []
  /** @type {Array<import('./original-positions').PositionTable | null>} */
  const tables = []
  return (source, line, column, isInitialiser) => {
    let table = tables[source]
    if (table === undefined) {
      table = createPositionTable(mapper.sources[source], contents[source], parseOriginal)
      tables[source] = table
    }
    return table === null ? undefined : isOriginalInitialiser(table, line, column, isInitialiser)
  }
}

/**
 * @param {string} code
 * @param {boolean} isModule
 * @returns {object} an ESTree Program
 */
function parse (code, isModule) {
  const parseWithOxc = getOxcParse()
  if (parseWithOxc !== null) {
    // CommonJS allows a top-level `return`.
    return parseWithOxc(code, { sourceType: isModule ? 'module' : 'commonjs', preserveParens: false })
  }
  return require('../../../../../vendor/dist/meriyah').parse(code, {
    module: isModule,
    globalReturn: !isModule,
    ranges: true,
  })
}

/**
 * @param {object | string | undefined} sourceMap
 * @returns {object | undefined}
 */
function toSourceMap (sourceMap) {
  if (typeof sourceMap === 'string') {
    try {
      sourceMap = JSON.parse(sourceMap)
    } catch {
      return
    }
  }
  return Array.isArray(sourceMap?.sources) ? sourceMap : undefined
}

/**
 * What instrumented code depends on besides its input: the code that instruments it and the code it
 * calls, and the parser.
 *
 * @returns {string | null} null when it cannot be known, and nothing is cached
 */
function getCacheSalt () {
  if (cacheSalt !== undefined) return cacheSalt
  try {
    const hash = createHash('sha1')
    for (const file of ['./instrument-source', './collector', './instrument', './original-positions', './source-map']) {
      hash.update(readFileSync(require.resolve(file)))
    }
    // The parser is named from its package rather than loaded: when every module comes from the
    // cache, nothing is parsed.
    let parser = 'meriyah'
    if (oxcParse !== null) {
      try {
        parser = `oxc-parser ${require('oxc-parser/package.json').version}`
        isOxcInCacheSalt = true
      } catch {}
    }
    hash.update(parser)
    cacheSalt = hash.digest('hex')
  } catch {
    cacheSalt = null
  }
  return cacheSalt
}

/**
 * What code this process instruments for others depends on besides its input, for a cache outside the
 * tracer that keeps the code across runs. The parser is loaded first, so the parser the salt names is the
 * one that runs.
 *
 * @param {string | undefined} cacheDirectory the directory given to instrumentSource
 * @returns {string | null} null when the code carries module keys that only this process tells apart
 */
function getInstrumentedCodeKey (cacheDirectory) {
  if (cacheDirectory === undefined) return null
  getOxcParse()
  return getCacheSalt()
}

/**
 * @param {string} directory
 * @param {string} key
 */
function getCachePath (directory, key) {
  return join(directory, CACHE_NAME, key.slice(0, 2), key)
}

/**
 * Whether `directory` holds instrumented code, as when an earlier run cached code there.
 *
 * @param {string} directory a cache directory
 */
function hasCachedCode (directory) {
  try {
    return statSync(join(directory, CACHE_NAME), { throwIfNoEntry: false })?.isDirectory() === true
  } catch {
    return false
  }
}

/**
 * @param {string} file a cache file
 */
function makeCacheDirectory (file) {
  const parent = dirname(file)
  if (!cacheDirectories.has(parent)) {
    mkdirSync(parent, { recursive: true })
    cacheDirectories.add(parent)
  }
}

/**
 * Locks the cache entry `key` while this thread instruments its code, so that the other processes and threads
 * that load the same code wait for the entry rather than instrument the code too.
 *
 * @param {string} directory
 * @param {string} key
 * @returns {boolean | undefined} true when this thread took the lock, false when another holds it, undefined when
 *   the directory cannot hold one
 */
function lockCachedCode (directory, key) {
  const file = getCachePath(directory, key)
  let isCreating = false
  try {
    makeCacheDirectory(file)
    isCreating = true
    writeFileSync(`${file}.lock`, String(process.pid), { flag: 'wx' })
    return true
  } catch (error) {
    if (isCreating && error.code === 'EEXIST') return false
    host.debug('Line coverage could not lock %s: %s', file, error.message)
  }
}

/**
 * @param {string} directory
 * @param {string} key
 */
function unlockCachedCode (directory, key) {
  try {
    rmSync(`${getCachePath(directory, key)}.lock`, { force: true })
  } catch {}
}

/**
 * Whether a live process took the lock less than CACHE_LOCK_TIMEOUT_MS ago.
 *
 * @param {string} lockFile
 */
function isLockHeld (lockFile) {
  let pid
  try {
    const lock = statSync(lockFile, { throwIfNoEntry: false })
    if (lock === undefined || now() - lock.mtimeMs > CACHE_LOCK_TIMEOUT_MS) return false
    pid = Number(readFileSync(lockFile, 'utf8'))
  } catch {
    return false
  }
  // The holder writes its process id once it has created the file. Another thread of this process may hold it.
  if (!(pid > 0) || pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

/**
 * Waits while another process or thread instruments the code of the cache entry `key`.
 *
 * @param {string} directory
 * @param {string} key
 * @returns {string | undefined} what readCachedCode returns once the entry is written, or undefined when the holder
 *   of the lock released it without writing the entry, died, or took too long
 */
function waitForCachedCode (directory, key) {
  const lockFile = `${getCachePath(directory, key)}.lock`
  const start = hrtime()
  try {
    for (let poll = 0; ; poll++) {
      // Checking the holder costs more than reading the entry.
      if (poll % 8 === 0 && !isLockHeld(lockFile)) return readCachedCode(directory, key)
      sleepCell ??= new Int32Array(new SharedArrayBuffer(4))
      Atomics.wait(sleepCell, 0, 0, 1)
      const code = readCachedCode(directory, key)
      if (code !== undefined) return code
      if (hrtime() - start > CACHE_LOCK_TIMEOUT_NS) return
    }
  } finally {
    stats.cacheWaits++
    stats.cacheWaitNs += hrtime() - start
  }
}

/**
 * @param {string} directory
 * @param {string} key
 * @returns {string | undefined} the instrumented code, empty for code that is not instrumented, or
 *   undefined when the cache does not have it
 */
function readCachedCode (directory, key) {
  let text
  try {
    text = readFileSync(getCachePath(directory, key), 'utf8')
  } catch {
    return
  }
  // A cache file starts with `<key>:<length of the code>\n`.
  const newline = text.indexOf('\n')
  if (newline === -1 || !text.startsWith(`${key}:`)) return
  const code = text.slice(newline + 1)
  if (Number(text.slice(key.length + 1, newline)) === code.length) return code
}

/**
 * @param {string} directory
 * @param {string} key
 * @param {string} code the instrumented code, empty for code that is not instrumented
 */
function writeCachedCode (directory, key, code) {
  const file = getCachePath(directory, key)
  const temporary = `${file}.${process.pid}-${threadId}`
  try {
    makeCacheDirectory(file)
    // Readers in other processes see the whole file or none.
    writeFileSync(temporary, `${key}:${code.length}\n${code}`)
    renameSync(temporary, file)
    stats.cacheWrites++
  } catch (error) {
    host.debug('Line coverage could not cache %s: %s', file, error.message)
    try {
      rmSync(temporary, { force: true })
    } catch {}
  }
}

/**
 * The key of instrumented code in a cache shared with other processes: a hash of everything the
 * code depends on.
 *
 * @param {string} salt
 * @param {string} code
 * @param {string} filename
 * @param {boolean} isModule
 * @param {object | string | undefined} sourceMap
 */
function getCacheKey (salt, code, filename, isModule, sourceMap) {
  return createHash('sha1')
    .update(`${salt}\0${rootPrefix}\0${filename}\0${isModule}\0`)
    .update(typeof sourceMap === 'string' ? sourceMap : JSON.stringify(sourceMap ?? null))
    .update('\0')
    .update(code)
    .digest('hex')
}

/**
 * Returns the instrumented code, or `code` when it cannot be instrumented.
 *
 * @param {string} code
 * @param {string} filename
 * @param {object} [options]
 * @param {boolean} [options.isModule]
 * @param {boolean} [options.reuse] keeps the result for the next call with the same filename and
 *   code, for frameworks that compile a module once per test file
 * @param {object | string | (() => object | string | undefined)} [options.sourceMap] maps `code` back
 *   to the files it was compiled from, or returns what does, and is then called only when the code
 *   is not reused. Without it, a source map the code names in a `sourceMappingURL` comment does.
 *   Lines are then reported in the original files, and code mapped to no line of a repository file
 *   is not probed.
 * @param {string} [options.cacheDirectory] a directory to keep instrumented code in, for other
 *   processes that instrument the same code. While one process instruments code, the others that load the
 *   same code wait for it.
 * @param {boolean} [options.writeCache] false to read code from the cache directory but write none there, for code
 *   that no other process loads before the cache is emptied
 */
function instrumentSource (
  code,
  filename,
  { isModule = false, reuse = false, sourceMap, cacheDirectory, writeCache = true } = {}
) {
  if (reuse) {
    const cached = instrumentedByFilename.get(filename)
    if (cached !== undefined && cached.code === code) return cached.instrumented
    const instrumented = instrumentSource(code, filename, { isModule, sourceMap, cacheDirectory, writeCache })
    instrumentedByFilename.set(filename, { code, instrumented })
    return instrumented
  }
  const start = hrtime()
  let key
  let isLocked = false
  try {
    const { createPositionMapper, getSourceMappingUrl, readSourceMapUrl } = require('./source-map')
    if (typeof sourceMap === 'function') sourceMap = sourceMap()
    let url
    if (sourceMap === undefined) {
      url = getSourceMappingUrl(code)
      // An inline map is part of the code, and is decoded only when the code is instrumented.
      if (url !== undefined && !url.startsWith('data:')) sourceMap = readSourceMapUrl(url, filename)
    }
    const salt = cacheDirectory === undefined ? null : getCacheSalt()
    if (salt === null) {
      key = String(nextModuleKey++)
    } else {
      key = getCacheKey(salt, code, filename, isModule, sourceMap)
      let cached = readCachedCode(cacheDirectory, key)
      if (cached === undefined && writeCache) {
        const locked = lockCachedCode(cacheDirectory, key)
        if (locked === true) {
          isLocked = true
          // The holder of an earlier lock may have written the entry since it was read.
          cached = readCachedCode(cacheDirectory, key)
        } else if (locked === false) {
          cached = waitForCachedCode(cacheDirectory, key)
        }
      }
      if (cached !== undefined) {
        stats.cacheHits++
        return cached === '' ? code : cached
      }
    }
    if (sourceMap === undefined && url !== undefined) sourceMap = readSourceMapUrl(url, filename)
    const map = toSourceMap(sourceMap)
    const { hasMovedTopLevelCode, instrument } = require('./instrument')
    const program = parse(code, isModule)
    let sources = [filename]
    let mapPosition
    let isSourceInitialiser
    if (map !== undefined) {
      const mapper = createPositionMapper(map, filename)
      sources = mapper.sources.map(source => getRepositoryFile(source) ?? null)
      mapPosition = (line, column) => {
        const original = mapper.mapPosition(line, column)
        return original === undefined || sources[original.source] === null ? undefined : original
      }
      // Only oxc-parser reads TypeScript.
      const parseWithOxc = getOxcParse()
      if (parseWithOxc !== null && hasMovedTopLevelCode(code, program, mapper, map.sourcesContent)) {
        isSourceInitialiser = createSourceInitialiserCheck(mapper, map.sourcesContent, parseWithOxc)
      }
    }
    const result = instrument(code, program, {
      moduleKey: key,
      sources,
      mapPosition,
      isSourceInitialiser,
    })
    // The salt is dropped when the parser it names fails to load.
    if (writeCache && salt !== null && cacheSalt !== null) {
      writeCachedCode(cacheDirectory, key, result ? result.code : '')
    }
    if (!result) return code
    stats.files++
    stats.bytesIn += code.length
    stats.bytesOut += result.code.length
    return result.code
  } catch (error) {
    stats.failures++
    host.debug('Line coverage could not instrument %s: %s', filename, error.message)
    return code
  } finally {
    // After the entry is written, so that whoever takes the lock next finds the entry.
    if (isLocked) unlockCachedCode(cacheDirectory, key)
    stats.instrumentNs += hrtime() - start
  }
}

/**
 * Whether `code` is instrumented already, as when another process instrumented it before handing it over.
 *
 * @param {string} code
 */
function isInstrumented (code) {
  return code.includes(COLLECTOR_LOOKUP)
}

/**
 * Sets the repository whose files are instrumented. A process that only instruments code for other
 * processes to run calls it instead of `enable`, and collects nothing.
 *
 * @param {string} root
 */
function setRoot (root) {
  if (root === rootSet) return
  rootSet = root
  let realRoot = root
  try {
    realRoot = realpathSync(root)
  } catch {}
  rootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep
  shouldInstrumentByFilename.clear()
  defaultCacheDirectory = undefined
  try {
    const modules = `${rootPrefix}node_modules`
    if (statSync(modules, { throwIfNoEntry: false })?.isDirectory()) defaultCacheDirectory = join(modules, '.cache')
  } catch {}
}

/** The repository root with a trailing separator, or an empty string before setRoot. */
function getRootPrefix () {
  return rootPrefix
}

module.exports = {
  configure,
  getDefaultCacheDirectory,
  getInstrumentedCodeKey,
  getParserInUse,
  getRepositoryFile,
  getRootPrefix,
  hasCachedCode,
  instrumentSource,
  isInstrumented,
  setRoot,
  shouldInstrument,
  stats,
}
