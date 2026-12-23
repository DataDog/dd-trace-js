'use strict'

const { readFileSync } = require('node:fs')

const { LRUCache } = require('../../../../vendor/dist/lru-cache')

// Keep only call positions, not source text or syntax trees, across retries and interleaved suites.
const files = new LRUCache({ max: 64 })

function clearTestSourceCache () {
  files.clear()
}

/**
 * Resolve a 1-based declaration position to the inclusive line of its closing parenthesis.
 * A stack frame can point at the method name or opening parenthesis instead of the start of the call.
 * @param {string | undefined} file
 * @param {number | undefined} line
 * @param {number} [column]
 */
function getTestSourceEnd (file, line, column) {
  if (!file || !Number.isInteger(line) || line < 1) return

  let calls = files.get(file)
  if (!calls) {
    try {
      calls = indexCalls(file)
    } catch {
      // Virtual files, unsupported syntax and missing optional parsers must not affect the test run.
      calls = new Map()
    }
    files.set(file, calls)
  }

  const candidates = calls.get(line)
  if (!candidates) return
  let end
  for (const call of candidates) {
    if (column && (column < call.start || column > call.open)) continue
    if (end !== undefined && end !== call.end) return
    end = call.end
  }
  return end
}

/** @param {string} file */
function indexCalls (file) {
  const source = readFileSync(file, 'utf8')
  const calls = new Map()
  const { query } = require('../../../../vendor/dist/esquery')
  let program
  if (/\.[cm]?tsx?$/i.test(file)) {
    // eslint-disable-next-line camelcase, no-undef
    const runtimeRequire = typeof __webpack_require__ === 'function' ? __non_webpack_require__ : require
    const { parseSync } = runtimeRequire('oxc-parser')
    const result = parseSync(file, source, { sourceType: 'unambiguous' })
    if (result.errors.length) return calls
    program = result.program
  } else {
    const { parse } = require('../../../../vendor/dist/meriyah')
    program = parse(source, { module: true, jsx: true, ranges: true })
  }

  const starts = [0]
  for (const match of source.matchAll(/\r\n|[\n\r\u2028\u2029]/g)) starts.push(match.index + match[0].length)

  /**
   * @param {number} line
   * @param {number} start
   * @param {number} open
   * @param {number} end
   */
  function addCall (line, start, open, end) {
    let candidates = calls.get(line)
    if (!candidates) {
      candidates = []
      calls.set(line, candidates)
    }
    // Traversal is outermost first. Keep test.each(rows)(name, fn), not the rows factory.
    if (candidates.at(-1)?.start !== start) candidates.push({ start, open, end })
  }

  for (const { start, end, callee } of query(program, 'CallExpression')) {
    // In it(...).timeout(...), the modifier is a separate call with the same AST start.
    const offset = callee.object?.type === 'CallExpression' ? callee.property.start : start
    const line = lineAt(starts, offset)
    const endLine = lineAt(starts, end - 1)
    addCall(line, offset - starts[line - 1] + 1, callee.end - starts[line - 1] + 1, endLine)

    // For a multiline factory or modifier, V8 can point at the final `)(` or `.skip` instead.
    const callLine = lineAt(starts, callee.end)
    if (callLine !== line) {
      const open = callee.end - starts[callLine - 1] + 1
      const method = callee.property?.start ?? callee.end
      addCall(callLine, method - starts[callLine - 1] + 1, open, endLine)
    }
  }
  return calls
}

/**
 * @param {number[]} starts
 * @param {number} offset
 */
function lineAt (starts, offset) {
  let low = 0
  let high = starts.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (starts[mid] <= offset) low = mid + 1
    else high = mid
  }
  return low
}

module.exports = { clearTestSourceCache, getTestSourceEnd }
