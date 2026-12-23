'use strict'

const { readFileSync } = require('node:fs')

const { LRUCache } = require('../../../../vendor/dist/lru-cache')

// Keep only call positions, not source text or syntax trees, across retries and interleaved suites.
const files = new LRUCache({ max: 64 })
const testNames = new Set(['it', 'test', 'specify', 'fit', 'xit', 'xtest', 'xspecify'])
const modifiers = new Set(['only', 'skip', 'todo', 'concurrent', 'sequential', 'fails', 'failing', 'fixme'])
const factories = new Set(['each', 'for', 'skipIf', 'runIf'])

function clearTestSourceCache () {
  files.clear()
}

/** @param {string} file */
function getSource (file) {
  let source = files.get(file)
  if (!source) {
    try {
      source = indexCalls(file)
    } catch {
      // Virtual files, unsupported syntax and missing optional parsers must not affect the test run.
      source = { calls: new Map(), declarations: [] }
    }
    files.set(file, source)
  }
  return source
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

  const candidates = getSource(file).calls.get(line)
  if (!candidates) return
  let end
  for (const call of candidates) {
    if (column && (column < call.start || column > call.open)) continue
    if (end !== undefined && end !== call.end) return
    end = call.end
  }
  return end
}

/**
 * Only narrow a changed file when every changed line belongs to a recognizable test declaration.
 * The map crosses worker/browser boundaries: undefined means unchanged, {} means file-wide impact,
 * and only an explicit false rules a declaration out. Git hunks and declarations are in source order.
 * @param {string} file
 * @param {number[] | undefined} lines
 * @returns {Record<number, boolean> | undefined}
 */
function getTestImpact (file, lines) {
  if (!lines?.length) return
  if (!file) return {}
  const source = getSource(file)
  if (source.lines !== lines) {
    source.lines = lines
    source.impact = getDeclarationImpact(source.declarations, lines)
  }
  return source.impact
}

/**
 * @param {{ line: number, callLine: number, endLine: number }[]} declarations
 * @param {number[]} lines
 * @returns {Record<number, boolean>}
 */
function getDeclarationImpact (declarations, lines) {
  const impact = {}
  let next = 0
  for (const { line, callLine, endLine } of declarations) {
    // A changed helper, hook or suite declaration can affect every test in the file.
    if (lines[next] < line) return {}
    while (lines[next] <= endLine) next++
    const changed = next > 0 && lines[next - 1] >= line
    impact[line] ||= changed
    if (callLine !== line) impact[callLine] ||= changed
  }
  return next === lines.length ? impact : {}
}

/**
 * @param {string} file
 * @param {number[] | undefined} lines
 * @param {{ line: number, column?: number } | undefined} location
 */
function isTestImpacted (file, lines, location) {
  const impact = getTestImpact(file, lines)
  if (!impact) return false
  return !location?.line || impact[location.line] !== false
}

/**
 * A changed declaration with a computed title could match any literal title at runtime.
 * Do not use titles to exclude tests in that case, or when a title occurs more than once.
 * @param {string} file
 * @param {Record<number, boolean>} impact
 * @returns {Map<string, number | undefined>}
 */
function getTestDeclarationLines (file, impact) {
  const lines = new Map()
  for (const { line, title } of getSource(file).declarations) {
    if (title === undefined) {
      if (impact[line] !== false) return new Map()
      continue
    }
    lines.set(title, lines.has(title) ? undefined : line)
  }
  return lines
}

/**
 * Never treat enclosing describe(), test.beforeEach(), etc. as a declaration. Unknown APIs
 * can still report source ranges from their stack positions, but cannot exclude sibling tests.
 * @param {import('estree').CallExpression['callee']} callee
 */
function isTestDeclaration (callee) {
  while (callee.type !== 'Identifier') {
    if (callee.type === 'CallExpression' || callee.type === 'TaggedTemplateExpression') {
      const factory = callee.type === 'CallExpression' ? callee.callee : callee.tag
      if (factory.type !== 'MemberExpression' || factory.property.type !== 'Identifier' ||
        !factories.has(factory.property.name)) return false
      callee = factory.object
    } else if (callee.type === 'MemberExpression' && callee.property.type === 'Identifier' &&
      modifiers.has(callee.property.name)) {
      callee = callee.object
    } else {
      return false
    }
  }
  return testNames.has(callee.name)
}

/**
 * @param {string} file
 * @param {string} source
 */
function parseSource (file, source) {
  if (/\.[cm]?tsx?$/i.test(file)) {
    // eslint-disable-next-line camelcase, no-undef
    const runtimeRequire = typeof __webpack_require__ === 'function' ? __non_webpack_require__ : require
    const { parseSync } = runtimeRequire('oxc-parser')
    const result = parseSync(file, source, { sourceType: 'unambiguous' })
    if (!result.errors.length) return result.program
    return
  }
  const { parse } = require('../../../../vendor/dist/meriyah')
  return parse(source, { module: true, jsx: true, ranges: true })
}

/**
 * A complete replacement of test declarations cannot have removed adjacent setup.
 * Partial fragments are not proof: their boundaries must be checked against the new source.
 * @param {string} file
 * @param {string[]} patch
 * @param {number} first
 * @param {number} count
 */
function removedOnlyTests (file, patch, first, count) {
  const name = /^-\s*(\w+)/.exec(patch[first])?.[1]
  if (!testNames.has(name) || !/\);?\s*$/.test(patch[first + count - 1])) return false
  let removed = ''
  for (let i = first; i < first + count; i++) {
    if (!patch[i]?.startsWith('-')) return false
    removed += patch[i].slice(1) + '\n'
  }
  try {
    const body = parseSource(file, removed)?.body
    return !!body?.length && body.every(statement =>
      statement.type === 'ExpressionStatement' && statement.expression.type === 'CallExpression' &&
      isTestDeclaration(statement.expression.callee))
  } catch {
    return false
  }
}

/** @param {string} file */
function indexCalls (file) {
  const source = readFileSync(file, 'utf8')
  const calls = new Map()
  const declarations = []
  const { query } = require('../../../../vendor/dist/esquery')
  const program = parseSource(file, source)
  if (!program) return { calls, declarations }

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

  for (const { start, end, callee, arguments: args } of query(program, 'CallExpression')) {
    // In it(...).timeout(...), the modifier is a separate call with the same AST start.
    const offset = callee.object?.type === 'CallExpression' ? callee.property.start : start
    const line = lineAt(starts, offset)
    const endLine = lineAt(starts, end - 1)
    addCall(line, offset - starts[line - 1] + 1, callee.end - starts[line - 1] + 1, endLine)

    // For a multiline factory or modifier, V8 can point at the final `)(` or `.skip` instead.
    const callLine = lineAt(starts, callee.end)
    if (isTestDeclaration(callee)) {
      const first = args[0]
      let title
      if (first?.type === 'Literal' && typeof first.value === 'string') title = first.value
      if (first?.type === 'TemplateLiteral' && first.expressions.length === 0) title = first.quasis[0].value.cooked
      declarations.push({ line, callLine, endLine, title })
    }
    if (callLine !== line) {
      const open = callee.end - starts[callLine - 1] + 1
      const method = callee.property?.start ?? callee.end
      addCall(callLine, method - starts[callLine - 1] + 1, open, endLine)
    }
  }
  return { calls, declarations }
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

module.exports = {
  clearTestSourceCache,
  getTestDeclarationLines,
  getTestImpact,
  getTestSourceEnd,
  isTestImpacted,
  removedOnlyTests,
}
