'use strict'

// Maps positions of code that was compiled from other files back to lines of those files, the way
// the accuracy checker reads source maps: a generated position takes the original line of the
// mapped segment with the greatest generated column at or before it on the same generated line.
// Segments without a source do not count, and a position with no such segment is not credited.

// Taken before any test runs, since tests replace fs and path functions.
const { readFileSync } = require('node:fs')
const { dirname, resolve } = require('node:path')

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE64_VALUES = new Int8Array(128).fill(-1)
for (let i = 0; i < BASE64.length; i++) BASE64_VALUES[BASE64.charCodeAt(i)] = i

const MARKER = 'sourceMappingURL='

/**
 * The text of the source map at `url`, which a script names in a `//# sourceMappingURL=` comment: an
 * inline data URL, or a file relative to the script.
 *
 * @param {string} url
 * @param {string} filename the script
 * @returns {string | undefined} undefined when it cannot be read
 */
function readSourceMapUrl (url, filename) {
  try {
    if (url.startsWith('data:')) {
      const comma = url.indexOf(',')
      const payload = url.slice(comma + 1)
      return url.slice(0, comma).includes(';base64')
        ? Buffer.from(payload, 'base64').toString('utf8')
        : decodeURIComponent(payload)
    }
    return readFileSync(resolve(dirname(filename), url), 'utf8')
  } catch {}
}

/**
 * The URL of a `//# sourceMappingURL=` (or `//@`) comment that ends the code, ignoring trailing
 * whitespace.
 *
 * @param {string} code
 * @returns {string | undefined}
 */
function getSourceMappingUrl (code) {
  let end = code.length
  while (end > 0 && isWhitespace(code.charCodeAt(end - 1))) end--
  const marker = code.lastIndexOf(MARKER, end)
  if (marker === -1) return
  const start = marker + MARKER.length
  if (start >= end) return
  for (let i = start; i < end; i++) {
    if (isWhitespace(code.charCodeAt(i))) return
  }
  let i = marker - 1
  while (i >= 0 && isWhitespace(code.charCodeAt(i))) i--
  const sign = code.charCodeAt(i)
  if ((sign !== 35 && sign !== 64) || code.charCodeAt(i - 1) !== 47 || code.charCodeAt(i - 2) !== 47) return
  return code.slice(start, end)
}

/**
 * @param {number} c
 */
function isWhitespace (c) {
  return c === 32 || (c >= 9 && c <= 13) || c === 0xA0 || c === 0x16_80 || (c >= 0x20_00 && c <= 0x20_0A) ||
    c === 0x20_28 || c === 0x20_29 || c === 0x20_2F || c === 0x20_5F || c === 0x30_00 || c === 0xFE_FF
}

/**
 * @typedef {object} PositionMapper
 * @property {string[]} sources the absolute path of each source
 * @property {(line: number, column: number) =>
 *   ({ source: number, line: number, column: number, start: number, end: number } | undefined)} mapPosition
 *   the lookup of a generated position (1-based line, 0-based column) as a source index, 1-based line and
 *   0-based column, with the columns of the generated line between which every position maps the same
 * @property {(startLine: number, startColumn: number, endLine: number, endColumn: number) => boolean}
 *   hasMappingBetween whether a segment with a source starts between two generated positions (1-based
 *   lines, 0-based columns), the end excluded
 */

/**
 * @param {object} map a parsed source map with a `sources` array
 * @param {string} filename the file of the code the map describes, which relative sources resolve against
 * @returns {PositionMapper}
 */
function createPositionMapper (map, filename) {
  const directory = dirname(filename)
  const sourceRoot = typeof map.sourceRoot === 'string' ? map.sourceRoot : ''
  const sources = map.sources.map(source =>
    resolve(directory, sourceRoot, String(source ?? '').replace(/^file:\/\//, '')))
  const { lines, unsortedLines } = decodeMappings(typeof map.mappings === 'string' ? map.mappings : '')
  return {
    sources,
    hasMappingBetween (startLine, startColumn, endLine, endColumn) {
      for (let line = startLine; line <= endLine && line <= lines.length; line++) {
        const segments = lines[line - 1]
        for (let i = 0; i < segments.length; i += 4) {
          const column = segments[i]
          if ((line > startLine || column >= startColumn) && (line < endLine || column < endColumn)) return true
        }
      }
      return false
    },
    mapPosition (line, column) {
      const segments = lines[line - 1]
      if (segments === undefined) return
      const unsorted = unsortedLines.has(segments)
      const found = unsorted ? scan(segments, column) : search(segments, column)
      if (found === -1) return
      const at = found * 4
      const next = at + 4
      return {
        source: segments[at + 1],
        line: segments[at + 2] + 1,
        column: segments[at + 3],
        start: unsorted ? column : segments[at],
        end: unsorted ? column + 1 : (next < segments.length ? segments[next] : Infinity),
      }
    },
  }
}

/**
 * @param {string} mappings
 * @returns {{ lines: number[][], unsortedLines: Set<number[]> }} for each generated line, quadruples of
 *   generated column, source index, 0-based original line and original column, for segments that have
 *   a source; and the lines whose quadruples are not ordered by generated column
 */
function decodeMappings (mappings) {
  const lines = []
  const unsortedLines = new Set()
  let segments = []
  let generatedColumn = 0
  let source = 0
  let originalLine = 0
  let originalColumn = 0
  // The fields of the current segment read so far, and the source, line and column deltas among them.
  let fields = 0
  let sourceDelta = 0
  let lineDelta = 0
  let columnDelta = 0
  let value = 0
  let shift = 0
  for (let i = 0; i <= mappings.length; i++) {
    // The end of the mappings ends the last line, as `;` ends the others.
    const c = i === mappings.length ? 59 : mappings.charCodeAt(i)
    if (c === 44 || c === 59) { // `,` or `;`
      if (fields >= 4) {
        source += sourceDelta
        originalLine += lineDelta
        originalColumn += columnDelta
        if (segments.length > 0 && generatedColumn < segments.at(-4)) unsortedLines.add(segments)
        segments.push(generatedColumn, source, originalLine, originalColumn)
      }
      fields = 0
      if (c === 59) {
        lines.push(segments)
        segments = []
        generatedColumn = 0
      }
      continue
    }
    const digit = c < 128 ? BASE64_VALUES[c] : -1
    if (digit === -1) continue
    // Source maps encode 32-bit values.
    value |= (digit & 31) << shift
    if (digit & 32) {
      shift += 5
      continue
    }
    const decoded = value & 1 ? -(value >>> 1) : value >>> 1
    if (fields === 0) generatedColumn += decoded
    else if (fields === 1) sourceDelta = decoded
    else if (fields === 2) lineDelta = decoded
    else if (fields === 3) columnDelta = decoded
    fields++
    value = 0
    shift = 0
  }
  return { lines, unsortedLines }
}

/**
 * The index of the last segment at or before `column`, or -1, in a line ordered by generated column.
 *
 * @param {number[]} segments quadruples of generated column, source, original line and column
 * @param {number} column
 */
function search (segments, column) {
  let found = -1
  let low = 0
  let high = segments.length / 4 - 1
  while (low <= high) {
    const middle = (low + high) >> 1
    if (segments[middle * 4] <= column) {
      found = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return found
}

/**
 * In a line that is not ordered, the index of the last segment before the first one past `column`,
 * or -1, as a reader that walks the line in order finds it.
 *
 * @param {number[]} segments quadruples of generated column, source, original line and column
 * @param {number} column
 */
function scan (segments, column) {
  let found = -1
  for (let i = 0; i < segments.length; i += 4) {
    if (segments[i] > column) break
    found = i / 4
  }
  return found
}

module.exports = { createPositionMapper, getSourceMappingUrl, readSourceMapUrl }
