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
 *   line: number, callLine: number, endLine: number, title?: string, prefix?: string, isRow: boolean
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
    source.impact = getDeclarationImpact(source.declarations, lines)
    // A generated position can land on an unchanged sibling with the same name.
    // A changed computed title (undefined) can collide with any runtime name.
    source.changedTitles = new Set()
    for (const { line, title } of source.declarations) {
      if (source.impact[line] !== false) source.changedTitles.add(title)
    }
  }
  return source.impact
}

/**
 * @param {Declaration[]} declarations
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
 * @param {string} [title]
 */
function isTestImpacted (file, lines, location, title) {
  const impact = getTestImpact(file, lines)
  if (!impact) return false
  if (!location?.line || !file) return true
  if (title === undefined) return impact[location.line] !== false
  const declaration = getTestDeclaration(file, location.line, location.column, title)
  if (!declaration || impact[declaration.line] !== false) return true
  const { changedTitles } = getSource(file)
  return changedTitles.has(undefined) || changedTitles.has(title)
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
  const { changedTitles, declarations, calls } = getSource(file)
  if (changedTitles.has(undefined)) return unchanged
  for (const { line, callLine, title } of declarations) {
    if (title === undefined || changedTitles.has(title)) continue
    unchanged[line] = title
    unchanged[callLine] = title
  }
  if (includeRows) {
    for (const [line, candidates] of calls) {
      if (candidates.length !== 1) continue
      const [{ start, open, declaration }] = candidates
      if (!declaration.isRow || !declaration.prefix) continue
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
 * Check deleted ranges against the original declarations. A hunk can span several
 * adjacent tests, but any uncovered line may have held shared setup.
 * @param {string} file
 * @param {string} source
 * @param {{ start: number, end: number }[]} ranges
 */
function removedOnlyTests (file, source, ranges) {
  try {
    const { declarations } = indexCalls(file, source)
    let index = 0
    for (const { start, end } of ranges) {
      let line = start
      while (line <= end) {
        while (declarations[index]?.endLine < line) index++
        const declaration = declarations[index]
        if (!declaration || declaration.line > line) return false
        line = declaration.endLine + 1
      }
    }
    return true
  } catch {
    return false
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
  const { query } = require('../../../../vendor/dist/esquery')
  const program = parseSource(file, source)
  if (!program) return { calls, declarations, byTitle }

  const starts = [0]
  for (const match of source.matchAll(/\r\n|[\n\r\u2028\u2029]/g)) starts.push(match.index + match[0].length)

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

  const rows = new Set()
  for (const node of query(program, 'VariableDeclarator, CallExpression')) {
    if (node.type === 'VariableDeclarator') {
      // Jest and Vitest also allow assigning the result of test.each(...) before calling it.
      if (node.id.type === 'Identifier' && node.init?.type === 'CallExpression' && isTestDeclaration(node.init)) {
        rows.add(node.id.name)
      }
      continue
    }
    const { start, end, callee, arguments: args } = node
    const mochaEach = callee.object?.type === 'CallExpression' && callee.property.name === 'it'
    const row = callee.type === 'Identifier' && rows.has(callee.name)
    if (!mochaEach && !row && !isTestDeclaration(callee)) continue
    const offset = callee.object?.type === 'CallExpression' ? callee.property.start : start
    const line = lineAt(starts, offset)
    const endLine = lineAt(starts, end - 1)
    const callLine = lineAt(starts, callee.end)
    const first = args[0]
    let title
    if (first?.type === 'Literal' && typeof first.value === 'string') title = first.value
    if (first?.type === 'TemplateLiteral' && first.expressions.length === 0) title = first.quasis[0].value.cooked
    // Row titles are expanded by the runner. The stable prefix can rule out a mismatched
    // position, but the format string is not a unique runtime title.
    let prefix
    let isRow = false
    if (first?.type === 'TemplateLiteral' && first.expressions.length) prefix = first.quasis[0].value.cooked
    if (title && (mochaEach || row || callee.type === 'CallExpression' || callee.type === 'TaggedTemplateExpression')) {
      const placeholder = title.search(/[%$]/)
      if (placeholder !== -1) {
        isRow = true
        prefix = title.slice(0, placeholder)
        title = undefined
      }
    }
    const declaration = { line, callLine, endLine, title, prefix, isRow }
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
  }
  return { calls, declarations, byTitle, hasComputedTitle }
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
  getTestDeclaration,
  getTestDeclarationLines,
  getTestImpact,
  getTestSourceEnd,
  getUnchangedTestTitles,
  isTestImpacted,
  removedOnlyTests,
}
