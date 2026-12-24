'use strict'

const { readFileSync } = require('node:fs')

const { LRUCache } = require('../../../../vendor/dist/lru-cache')

// Keep only call positions, not source text or syntax trees, across retries and interleaved suites.
const files = new LRUCache({ max: 64 })
const testNames = new Set(['it', 'test', 'specify', 'fit', 'xit', 'xtest', 'xspecify'])
const modifiers = new Set(['only', 'skip', 'todo', 'concurrent', 'sequential', 'fails', 'failing', 'fixme'])
const factories = new Set(['each', 'for', 'skipIf', 'runIf'])

/**
 * @typedef {{
 *   line: number, callLine: number, endLine: number, gitLine: number, gitEndLine: number,
 *   title?: string, prefix?: string, isRow: boolean
 * }} Declaration
 * @typedef {Record<number, string | { prefix: string, start: number, open: number }> & {
 *   changed?: string[]
 * }} UnchangedTestTitles
 */

function clearTestSourceCache () {
  files.clear()
}

/** @param {string} file */
function getSource (file) {
  let source = files.get(file)
  if (!source) {
    try {
      source = indexCalls(file, readFileSync(file, 'utf8'))
    } catch {
      // Virtual files, unsupported syntax and missing optional parsers must not affect the test run.
      source = { calls: new Map(), declarations: [], byTitle: new Map() }
    }
    files.set(file, source)
  }
  return source
}

/**
 * A transformed stack may land on a different declaration in the original file. Check
 * the leaf title, not the full suite name, and only relocate using a unique literal.
 * @param {string | undefined} file
 * @param {number | undefined} line
 * @param {number} [column]
 * @param {string} [title]
 * @returns {Declaration | undefined}
 */
function getTestDeclaration (file, line, column, title) {
  if (!file || !Number.isInteger(line) || line < 1) return
  if (title !== undefined && typeof title !== 'string') return
  const source = getSource(file)
  const candidates = source.calls.get(line)
  let match
  if (candidates) {
    for (const { start, open, declaration } of candidates) {
      if (column && (column < start || column > open)) continue
      if (title !== undefined && declaration.title !== title) {
        if (declaration.title !== undefined || source.byTitle.has(title)) continue
        if (declaration.prefix && !title.startsWith(declaration.prefix)) continue
      }
      if (match && match.endLine !== declaration.endLine) return
      match = declaration
    }
  }
  if (match) return match
  if (title && !source.hasComputedTitle) return source.byTitle.get(title)
}

/**
 * Callers that already resolved their start line must not pair it with another declaration's end.
 * @param {string | undefined} file
 * @param {number | undefined} line
 * @param {number} [column]
 * @param {string} [title]
 */
function getTestSourceEnd (file, line, column, title) {
  const declaration = getTestDeclaration(file, line, column, title)
  if (declaration && (declaration.line === line || declaration.callLine === line)) return declaration.endLine
}

/**
 * Only narrow a changed file when every changed line belongs to a recognizable test declaration.
 * Undefined means unchanged, {} means file-wide impact, and only an explicit false rules
 * a declaration out. Git hunks and declarations are in source order.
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
    source.impact = getDeclarationImpact(source.declarations, lines, source.sharedLines)
    // A generated position can land on an unchanged sibling with the same name.
    // Only rows with a stable prefix can rule out collisions without a literal title.
    source.changedTitles = new Set()
    source.changedPrefixes = new Set()
    for (const { line, title, isRow, prefix } of source.declarations) {
      if (source.impact[line] === false) continue
      if (isRow && prefix) source.changedPrefixes.add(prefix)
      else source.changedTitles.add(title)
    }
  }
  return source.impact
}

/**
 * @param {Declaration[]} declarations
 * @param {number[]} lines
 * @param {Set<number>} [sharedLines]
 * @returns {Record<number, boolean>}
 */
function getDeclarationImpact (declarations, lines, sharedLines) {
  const impact = {}
  let next = 0
  for (const { line, callLine, gitLine, gitEndLine } of declarations) {
    // A changed helper, hook or suite declaration can affect every test in the file.
    if (lines[next] < gitLine) return {}
    while (lines[next] <= gitEndLine) {
      if (sharedLines?.has(lines[next])) return {}
      next++
    }
    const changed = next > 0 && lines[next - 1] >= gitLine
    impact[line] ||= changed
    if (callLine !== line) impact[callLine] ||= changed
  }
  return next === lines.length ? impact : {}
}

/**
 * @param {Set<string>} prefixes
 * @param {string} title
 * @param {boolean} [isPrefix]
 */
function matchesChangedRow (prefixes, title, isPrefix = false) {
  for (const prefix of prefixes) {
    if (title.startsWith(prefix) || (isPrefix && prefix.startsWith(title))) return true
  }
  return false
}

/**
 * @param {string} file
 * @param {number[] | undefined} lines
 * @param {{ line: number, column?: number } | undefined} location
 * @param {string} [title]
 */
function isTestImpacted (file, lines, location, title) {
  const impact = getTestImpact(file, lines)
  if (!impact) return false
  if (!location?.line || !file) return true
  if (title === undefined) return impact[location.line] !== false
  const declaration = getTestDeclaration(file, location.line, location.column, title)
  if (!declaration || impact[declaration.line] !== false) return true
  const { changedTitles, changedPrefixes } = getSource(file)
  return changedTitles.has(undefined) || changedTitles.has(title) || matchesChangedRow(changedPrefixes, title)
}

/**
 * Only exclude a test if both its position and its name are accounted for. The result
 * is also sent to Vitest workers, which cannot consult the source index in Browser Mode.
 * @param {string} file
 * @param {number[] | undefined} lines
 * @param {boolean} [includeRows]
 * @returns {UnchangedTestTitles | undefined}
 */
function getUnchangedTestTitles (file, lines, includeRows = false) {
  const impact = getTestImpact(file, lines)
  if (!impact) return
  const unchanged = {}
  const { changedTitles, changedPrefixes, declarations, calls } = getSource(file)
  if (changedTitles.has(undefined)) return unchanged
  for (const { line, callLine, title } of declarations) {
    if (title === undefined || changedTitles.has(title) || matchesChangedRow(changedPrefixes, title)) continue
    unchanged[line] = title
    unchanged[callLine] = title
  }
  if (includeRows) {
    for (const [line, candidates] of calls) {
      if (candidates.length !== 1) continue
      const [{ start, open, declaration }] = candidates
      if (!declaration.isRow || !declaration.prefix || matchesChangedRow(changedPrefixes, declaration.prefix, true)) {
        continue
      }
      // A generated location may put a changed literal under an unchanged row's prefix.
      unchanged.changed ??= [...changedTitles]
      unchanged[line] = { prefix: declaration.prefix, start, open }
    }
  }
  return unchanged
}

/**
 * A changed declaration with a computed title could match any literal title at runtime.
 * Return a separate map because Cypress also removes duplicates observed at runtime.
 * @param {string} file
 * @param {Record<number, boolean>} impact
 * @returns {Map<string, number | undefined>}
 */
function getTestDeclarationLines (file, impact) {
  const lines = new Map()
  const { declarations, changedPrefixes } = getSource(file)
  for (const { line, title, isRow, prefix } of declarations) {
    if (title === undefined) {
      if (impact[line] !== false && !(isRow && prefix)) return new Map()
      continue
    }
    if (changedPrefixes && matchesChangedRow(changedPrefixes, title)) continue
    lines.set(title, lines.has(title) ? undefined : line)
  }
  return lines
}

/**
 * Never treat enclosing describe(), test.beforeEach(), etc. as a declaration.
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
 * Only a deletion inside a surviving test needs a gap marker. When a hunk removes
 * whole declarations, no survivor owns that gap. Other code, even on the same
 * line as a test, can be shared setup and keeps the file eligible.
 * @param {string} file
 * @param {string} source
 * @param {{ start: number, end: number, gap?: number }[]} ranges
 * @param {number[]} lines
 * @returns {number[]}
 */
function getSurvivingTestChanges (file, source, ranges, lines) {
  try {
    const starts = getLineStarts(source, /\n/g)
    const calls = []
    visitTestCalls(file, source, ({ start, end }) => calls.push({ start, end }))
    let deleted
    let index = 0
    for (const { start, end, gap } of ranges) {
      const from = starts[start - 1]
      const to = starts[end] ?? source.length
      if (from === undefined || end > starts.length) return [0]
      while (calls[index]?.end <= from) index++
      let cursor = from
      let complete = true
      while (calls[index]?.start < to) {
        const call = calls[index]
        if (call.start > cursor && !/^[\s;]*$/.test(source.slice(cursor, call.start))) return [0]
        if (call.start < from || call.end > to) complete = false
        cursor = Math.max(cursor, call.end)
        if (cursor >= to) break
        index++
      }
      if (cursor === from || (cursor < to && !/^[\s;]*$/.test(source.slice(cursor, to)))) return [0]
      if (gap !== undefined && complete) {
        deleted ??= new Set()
        deleted.add(gap)
      }
    }
    return deleted ? lines.filter(line => !deleted.has(line)) : lines
  } catch {
    return [0]
  }
}

/**
 * @param {string} source
 * @param {RegExp} breaks
 */
function getLineStarts (source, breaks) {
  const starts = [0]
  for (const match of source.matchAll(breaks)) starts.push(match.index + match[0].length)
  return starts
}

/**
 * @param {string} file
 * @param {string} source
 * @param {(call: import('estree').CallExpression & { start: number, end: number }, isRow: boolean) => void} visit
 */
function visitTestCalls (file, source, visit) {
  const { query } = require('../../../../vendor/dist/esquery')
  const program = parseSource(file, source)
  if (!program) return
  const rows = new Set()
  for (const node of query(program, 'VariableDeclarator, CallExpression')) {
    if (node.type === 'VariableDeclarator') {
      // Jest and Vitest also allow assigning the result of test.each(...) before calling it.
      if (node.id.type === 'Identifier' && node.init?.type === 'CallExpression' && isTestDeclaration(node.init)) {
        rows.add(node.id.name)
      }
      continue
    }
    const { callee } = node
    const mochaEach = callee.object?.type === 'CallExpression' && callee.property.name === 'it'
    const row = callee.type === 'Identifier' && rows.has(callee.name)
    if (!mochaEach && !row && !isTestDeclaration(callee)) continue
    visit(node, mochaEach || row || callee.type === 'CallExpression' || callee.type === 'TaggedTemplateExpression')
  }
}

/**
 * @param {string} file
 * @param {string} source
 */
function indexCalls (file, source) {
  const calls = new Map()
  const declarations = []
  const byTitle = new Map()
  let hasComputedTitle = false
  // Git splits on LF only. Keep stack locations in JavaScript coordinates, including
  // lone carriage returns and Unicode line separators inside template literals.
  const gitStarts = getLineStarts(source, /\n/g)
  const starts = /\r(?!\n)|[\u2028\u2029]/.test(source)
    ? getLineStarts(source, /\r\n|[\n\r\u2028\u2029]/g)
    : gitStarts
  let sharedLines
  let previousEnd = 0
  let previousLine = 0

  /**
   * A boundary line is shared if anything besides separators occurs outside the calls.
   * @param {number} line
   * @param {number} from
   * @param {number} to
   */
  function checkBoundary (line, from, to) {
    if (from < to && /[^\s;]/.test(source.slice(from, to))) {
      sharedLines ??= new Set()
      sharedLines.add(line)
    }
  }

  /**
   * @param {number} line
   * @param {number} start
   * @param {number} open
   * @param {Declaration} declaration
   */
  function addCall (line, start, open, declaration) {
    let candidates = calls.get(line)
    if (!candidates) {
      candidates = []
      calls.set(line, candidates)
    }
    // Traversal is outermost first. Keep test.each(rows)(name, fn), not the rows factory.
    if (candidates.at(-1)?.start !== start) candidates.push({ start, open, declaration })
  }

  visitTestCalls(file, source, ({ start, end, callee, arguments: args }, parameterized) => {
    const offset = callee.object?.type === 'CallExpression' ? callee.property.start : start
    const line = lineAt(starts, offset)
    const endLine = lineAt(starts, end - 1)
    const callLine = lineAt(starts, callee.end)
    const gitLine = starts === gitStarts && start === offset ? line : lineAt(gitStarts, start)
    const gitEndLine = starts === gitStarts ? endLine : lineAt(gitStarts, end - 1)
    if (start >= previousEnd) {
      if (previousLine && previousLine !== gitLine) checkBoundary(previousLine, previousEnd, gitStarts[previousLine])
      checkBoundary(gitLine, Math.max(previousEnd, gitStarts[gitLine - 1]), start)
      previousEnd = end
      previousLine = gitEndLine
    }
    const first = args[0]
    let title
    if (first?.type === 'Literal' && typeof first.value === 'string') title = first.value
    if (first?.type === 'TemplateLiteral' && first.expressions.length === 0) title = first.quasis[0].value.cooked
    // Row titles are expanded by the runner. The stable prefix can rule out a mismatched
    // position, but the format string is not a unique runtime title.
    let prefix
    let isRow = false
    if (first?.type === 'TemplateLiteral' && first.expressions.length) prefix = first.quasis[0].value.cooked
    if (title && parameterized) {
      const placeholder = title.search(/[%$]/)
      if (placeholder !== -1) {
        isRow = true
        prefix = title.slice(0, placeholder)
        title = undefined
      }
    }
    const declaration = { line, callLine, endLine, gitLine, gitEndLine, title, prefix, isRow }
    declarations.push(declaration)
    if (title === undefined) hasComputedTitle = true
    else byTitle.set(title, byTitle.has(title) ? undefined : declaration)
    addCall(line, offset - starts[line - 1] + 1, callee.end - starts[line - 1] + 1, declaration)

    // For a multiline factory or modifier, V8 can point at the final `)(` or `.skip` instead.
    if (callLine !== line) {
      const open = callee.end - starts[callLine - 1] + 1
      const method = callee.property?.start ?? callee.end
      addCall(callLine, method - starts[callLine - 1] + 1, open, declaration)
    }
  })
  if (previousLine) checkBoundary(previousLine, previousEnd, gitStarts[previousLine] ?? source.length)
  return { calls, declarations, byTitle, hasComputedTitle, sharedLines }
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
  getSurvivingTestChanges,
  getTestDeclaration,
  getTestDeclarationLines,
  getTestImpact,
  getTestSourceEnd,
  getUnchangedTestTitles,
  isTestImpacted,
}
