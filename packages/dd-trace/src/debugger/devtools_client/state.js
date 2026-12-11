'use strict'

const { posix } = require('path')
const { computeSourceURL } = /** @type {{ computeSourceURL: (root: unknown, source: string) => string }} */ (
  require('../../../../../vendor/dist/source-map/lib/util')
)
const { decodeFileUrl, safeDecodeURIComponent } = require('../../util')
const { loadSourceMapSync, getOriginalPosition } = require('./source-maps')
const session = require('./session')
const log = require('./log')

/**
 * @typedef {object} StackFrame
 * @property {string} fileName - The file name
 * @property {string} function - The function name
 * @property {number} lineNumber - The line number (1-indexed)
 * @property {number} columnNumber - The column number (1-indexed)
 */

/**
 * @typedef {object} ScriptInfo
 * @property {string | null} url - The URL of the script
 * @property {string | null} scriptId - The script identifier
 * @property {string | null} sourceMapURL - The source map URL if available
 * @property {string | null} source - The source content if available
 */

const WINDOWS_DRIVE_LETTER_REGEX = /[a-zA-Z]/

const loadedScripts = []
const scriptUrls = new Map()
const scriptSourceMaps = new Map()
let reEvaluateProbesTimer = null

module.exports = {
  locationToBreakpoint: new Map(),
  breakpointToProbes: new Map(),
  probeToLocation: new Map(),
  samplingIndexToProbe: new Map(),

  _loadedScripts: loadedScripts, // Only exposed for testing
  _scriptUrls: scriptUrls, // Only exposed for testing

  /**
   * Find the script to inspect based on a partial or absolute path. Handles both Windows and POSIX paths.
   *
   * @param {string} path - Partial or absolute path to match against loaded scripts
   * @returns {ScriptInfo | null} - Object containing `url`, `scriptId`, `sourceMapURL`, and `source` - or null
   *   if no match
   */
  findScriptFromPartialPath (path) {
    if (!path) return null // This shouldn't happen, but better safe than sorry

    if (path.startsWith('file:')) path = decodeFileUrl(path)
    path = path.toLowerCase()

    const bestMatch = { url: null, scriptId: null, sourceMapURL: null, source: null }
    let maxMatchLength = -1
    let bestFilePathLength = 0
    let bestIsDecoded = false

    for (const { filePath, decoded, url, scriptId, sourceMapURL, source } of loadedScripts) {
      let i = filePath.length - 1
      let j = path.length - 1
      let matchLength = 0
      let lastBoundaryPos = -1
      let atBoundary = false

      // Compare characters from the end
      while (i >= 0 && j >= 0) {
        const fileChar = filePath[i]
        const pathChar = path[j]

        // Check if both characters is a path boundary
        const isBoundary = (fileChar === '/' || fileChar === '\\') && (pathChar === '/' || pathChar === '\\' ||
          (j === 1 && pathChar === ':' && WINDOWS_DRIVE_LETTER_REGEX.test(path[0])))

        // If both are boundaries, or if characters match exactly
        if (isBoundary || fileChar === pathChar) {
          if (isBoundary) {
            atBoundary = true
            lastBoundaryPos = matchLength
          } else {
            atBoundary = false
          }
          matchLength++
          i--
          j--
        } else {
          break
        }
      }

      // If we've matched the entire path pattern, ensure it starts at a path boundary
      if (j === -1) {
        if (i >= 0) {
          // If there are more characters in the file path, the next one must be a slash
          if (filePath[i] === '/' || filePath[i] === '\\') {
            atBoundary = true
            lastBoundaryPos = matchLength
          }
        } else {
          atBoundary = true
          lastBoundaryPos = matchLength
        }
      }

      // If we found a valid match and it's better than our previous best
      if (atBoundary && (
        lastBoundaryPos > maxMatchLength ||
        (lastBoundaryPos === maxMatchLength && (
          filePath.length < bestFilePathLength || // Prefer shorter paths
          (filePath.length === bestFilePathLength && bestIsDecoded && !decoded) // Then literal over decoded paths
        ))
      )) {
        maxMatchLength = lastBoundaryPos
        bestFilePathLength = filePath.length
        bestIsDecoded = decoded
        bestMatch.url = url
        bestMatch.scriptId = scriptId
        bestMatch.sourceMapURL = sourceMapURL
        bestMatch.source = source
      }
    }

    return maxMatchLength === -1 ? null : bestMatch
  },

  /**
   * Get the stack from call frames.
   *
   * @param {Array<import('inspector').Debugger.CallFrame>} callFrames - The call frames to get the stack from.
   * @returns {Promise<Array<StackFrame>>} - The stack from call frames.
   */
  getStackFromCallFrames (callFrames) {
    return Promise.all(callFrames.map(async (frame) => {
      // TODO: Possible race condition: If the breakpoint is in the process of being removed, and this is the last
      // breakpoint, it will also stop the debugging session, which in turn will clear the state, which means clearing
      // the `scriptUrls` map. That might result in this the `scriptUrls.get` call above returning `undefined`, which
      // will throw when `startsWith` is called on it.
      let fileName = scriptUrls.get(frame.location.scriptId)
      if (fileName.startsWith('file://')) fileName = decodeFileUrl(fileName.slice(7))

      let lineNumber = frame.location.lineNumber + 1 // Beware! lineNumber is zero-indexed
      let columnNumber = (frame.location.columnNumber ?? 0) + 1 // Beware! columnNumber is zero-indexed

      // Check if this script has a source map
      const sourceMapInfo = scriptSourceMaps.get(frame.location.scriptId)
      if (sourceMapInfo) {
        try {
          const original = await getOriginalPosition(
            sourceMapInfo.url,
            frame.location.lineNumber + 1, // CDP uses 0-indexed
            (frame.location.columnNumber ?? 0) + 1,
            sourceMapInfo.sourceMapURL
          )

          if (original.source && original.line !== null) {
            // Convert source map source path to absolute file path. Decode the directory and the source separately,
            // so a `%` that doesn't start an escape sequence in one doesn't keep the other encoded.
            const dir = safeDecodeURIComponent(posix.dirname(new URL(sourceMapInfo.url).pathname))
            fileName = resolveSource(dir, decodeFileUrl(original.source))
            lineNumber = original.line
            columnNumber = original.column ?? columnNumber
          }
        } catch (err) {
          // If source map transformation fails, use generated positions
          log.warn('[debugger:devtools_client] Failed to apply source map to stack frame', err)
        }
      }

      return {
        fileName,
        function: frame.functionName,
        lineNumber,
        columnNumber,
      }
    }))
  },

  // The maps locationToBreakpoint, breakpointToProbes, and probeToLocation are always updated when breakpoints are
  // removed. Therefore they do not need to get manually cleared. Only the state internal to this file needs to be
  // cleared.
  clearState () {
    loadedScripts.length = 0
    scriptUrls.clear()
    scriptSourceMaps.clear()
  },
}

// Known params.url protocols:
// - `node:` - Ignored, as we don't want to instrument Node.js internals
// - `wasm:` - Ignored, as we don't support instrumenting WebAssembly
// - `file:` - Regular on-disk file
// Unknown params.url values:
// - `structured-stack` - Not sure what this is, but should just be ignored
// - `` - Not sure what this is, but should just be ignored
session.on('Debugger.scriptParsed', ({ params }) => {
  scriptUrls.set(params.scriptId, params.url)
  if (params.url.startsWith('file:')) {
    // V8 percent-encodes characters such as spaces in script URLs, but probes use literal file paths
    if (params.sourceMapURL) {
      scriptSourceMaps.set(params.scriptId, {
        url: params.url,
        sourceMapURL: params.sourceMapURL,
      })
      const dir = safeDecodeURIComponent(posix.dirname(new URL(params.url).pathname))
      const { url, scriptId, sourceMapURL } = params
      // Register the sources only once all of them resolve, as the `source-map` dependency rejects the whole map
      // otherwise, such as for a root it can't resolve sources against
      const scripts = []
      try {
        const map = loadSourceMapSync(url, sourceMapURL)
        // An index map, such as the ones Turbopack writes, has no sources of its own. Each of its sections holds a
        // regular map, and the `source-map` dependency looks up a source in each of these maps in turn.
        const maps = map.sections == null ? [map] : map.sections.map((section) => section?.map)
        if (!maps.every((regularMap) => Array.isArray(regularMap?.sources))) {
          throw new TypeError('Source map has neither sources nor sections that each have a map with sources')
        }
        for (const { sources, sourceRoot } of maps) {
          // ECMA-426 prefixes each source with the root of its map, followed by a `/` if the root has none. Like the
          // `source-map` dependency, ignore an empty root, which the TypeScript compiler writes by default.
          let prefix = sourceRoot || ''
          if (prefix !== '' && !prefix.endsWith('/')) prefix += '/'
          for (const source of sources) {
            // A source is `null` when it's unknown, such as for code a bundler generated
            if (typeof source !== 'string') continue
            const rootedSource = prefix + source
            const script = {
              // Lowercase file paths once here, rather than on every probe lookup
              filePath: `file://${resolveSource(dir, rootedSource)}`.toLowerCase(),
              decoded: false,
              url,
              scriptId,
              sourceMapURL,
              // The `source-map` dependency finds a source by comparing it to the sources of each map, which it
              // prefixes with the map's root and normalizes with internal functions. Pass it a source prepared the
              // same way, so it can tell apart sources that only differ in the roots of their sections.
              // TODO: Consider swapping out the `source-map` dependency for something better so we don't need this.
              source: computeSourceURL(sourceRoot, source),
            }
            scripts.push(script)
            // Some bundlers, such as Turbopack, percent-encode sources. Others, such as webpack, write them as is.
            // Match both, but prefer the literal path when the two tie.
            const decodedSource = decodeFileUrl(rootedSource)
            if (decodedSource !== rootedSource) {
              scripts.push({
                ...script,
                filePath: `file://${resolveSource(dir, decodedSource)}`.toLowerCase(),
                decoded: true,
              })
            }
          }
        }
      } catch (err) {
        if (typeof sourceMapURL === 'string' && sourceMapURL.startsWith('data:')) {
          log.error('[debugger:devtools_client] could not load inline source map for "%s"', url, err)
        } else {
          log.error('[debugger:devtools_client] could not load source map "%s" for "%s"', sourceMapURL, url, err)
        }
        return
      }
      for (const script of scripts) loadedScripts.push(script)
    } else {
      const { url, scriptId, sourceMapURL } = params
      loadedScripts.push({
        filePath: decodeFileUrl(url).toLowerCase(),
        decoded: false,
        url,
        scriptId,
        sourceMapURL,
        source: undefined,
      })
    }

    if (reEvaluateProbesTimer === null) {
      reEvaluateProbesTimer = setTimeout(() => {
        session.emit('scriptLoadingStabilized')
      }, 500)
      reEvaluateProbesTimer.unref?.()
    } else {
      reEvaluateProbesTimer.refresh()
    }
  }
})

/**
 * Resolve a source map source against the directory of its script. Sources use `/` as the separator, but some
 * compilers write `\` on Windows.
 *
 * @param {string} dir - The decoded directory of the script
 * @param {string} source - The source, as listed in the source map
 */
function resolveSource (dir, source) {
  return posix.join(dir, source.replaceAll('\\', '/'))
}
