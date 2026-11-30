'use strict'

// Inserts per-test line probes into JavaScript source text.
//
// A line counts in a window when code on it began to run in that window. Code is the start of an
// ESTree statement or expression node (a position), counted by the rules of the accuracy checker's
// definition: when control reaches it, so an untaken branch, a short-circuited operand or the rest
// of a line after a throw does not count; a function declaration when its scope is entered; a
// method header when the class definition reaches it; code after an `await` or `yield` in the
// window in which it resumes.
//
// A probe stores 1 into a module-scope variable that stands for one line of one source file (a
// slot). The walk follows evaluation order and leaves out a probe when a probe for the same slot
// has run on every path since the current activation started or last resumed. Probes that run at
// the same instant share one place, which is the cheapest one available: before a statement,
// inside a block, around an expression, in the key of a property access, or right after an
// expression that may throw, through an identity call. Positions with no such place, like a method
// header, take a computed key or a synthetic declaration.
//
// The first probe of an activation checks the module's touched flag, and calls the collector when it
// is clear: the collector works out who owns the running context and queues the module's reader.
// Code that may start a new job, so run in another context, calls the collector unconditionally:
// the first probe after each resumption, and the first probe of a function passed inline to
// `then`, `catch`, `finally` or `queueMicrotask`.
//
// Inserted text never contains a newline, so line numbers stay intact.

const { COLLECTOR_LOOKUP, encodeTable } = require('./collector')

const UNMAPPED = -2
const TOUCHED = -1

// What the first probe of an activation segment does with the module's touched flag.
const TOUCH_IF_CLEAR = 1
const TOUCH_ALWAYS = 2

// Calls whose function arguments run as a job of their own.
const JOB_METHODS = new Set(['then', 'catch', 'finally'])

const LIST = 0
const SLOT = 1
const LABEL = 2

// Slots are bits of module-scope integers, 30 per variable so the values stay small integers.
const SLOTS_PER_WORD = 30

const RANK_CLOSER = 0
const RANK_PREFIX = 1
const RANK_OPENER = 2
const RANK_REPLACE = 3

const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])

// The text of a source where a function that is not a method starts: an `async` or `function` keyword, the
// parameters of an arrow or the type parameters before them, or its one parameter. Some compilers map a
// declaration to the `export` before it.
const FUNCTION_START = /(export\s+(?:default\s+)?)?(?:async\b|function\b|\(|<|[\w$]+\s*=>)/y
// The text of a source from where the block body of a function maps to: the brace that opens the body.
const BLOCK_BODY_START = /[^{\n]*\{/y
// The text of a source from the start of an arrow to where its expression body maps to.
const ARROW_BODY_START = /=>[\s(]*$/
// Code that awaits or yields has one of these keywords, which cannot be written with escapes.
const SUSPENSION_KEYWORD = /await|yield/g

/**
 * @typedef {object} InstrumentOptions
 * @property {string} [moduleKey] identifies the instrumented code: the module gives it to the collector,
 *   with its slot table, the first time it runs
 * @property {Array<string | null>} [sources] the file each source stands for, null for a source whose
 *   lines count nowhere; one entry, for the code itself, when there is no `mapPosition`
 * @property {(line: number, column: number) => (MappedPosition | undefined)} [mapPosition]
 *   maps a generated position (1-based line, 0-based column) to a source and its 1-based line, or
 *   undefined when the position is not credited
 * @property {(source: number, line: number, column: number, isInitialiser: boolean) => (boolean | undefined)}
 *   [isSourceInitialiser] whether a mapped position is initialiser code by the structure of its source,
 *   given whether the structure of the code makes it initialiser code; undefined keeps the latter
 *
 * @typedef {{ source: number, line: number, column?: number, start?: number, end?: number }} MappedPosition
 *   `column` is the position's column in the source; `start` and `end` are the columns of the generated
 *   line between which every position maps the same
 *
 * @typedef {{ source: number, line: number, init: boolean }} Slot
 */

/**
 * @param {string} code
 * @param {object} program the ESTree Program of `code`, with UTF-16 `start` and `end`
 * @param {InstrumentOptions} options
 * @returns {{ code: string, slots: Slot[], unprobed: number } | undefined} undefined when nothing is
 *   probed. Slot `i` is bit `i % 30` of word `Math.floor(i / 30)` in what the reader writes.
 */
function instrument (code, program, options) {
  return new Instrumenter(code, program, options).run()
}

/**
 * Whether the structure of the sources may tell initialiser code apart differently than the structure of
 * the code does. It may when a compiler moves code from the top level of a source into a function, as when
 * it compiles a class, an enum, a namespace or a static block into a function that it calls at once, and
 * when the map puts the body of a function before the start of the function in the source, or on another
 * line than the brace that opens the body there. Otherwise each function holds code of the function of the
 * source that it starts at, and code inside that function is not initialiser code either way. A map that
 * puts the body at the same place as the start, as SWC maps `() => {` in one segment, is too coarse to tell
 * the body from the header, and the structure of the code is kept for it. A function in which the map
 * credits nothing runs no code of the sources, and other functions are inside one of these.
 *
 * @param {string} code
 * @param {object} program the ESTree Program of `code`, with UTF-16 `start` and `end`
 * @param {import('./source-map').PositionMapper} mapper the source map of `code`
 * @param {unknown} sourcesContent the source map's texts of its sources
 */
function hasMovedTopLevelCode (code, program, mapper, sourcesContent) {
  const contents = Array.isArray(sourcesContent) ? sourcesContent : []
  const lineStarts = getNewlineStarts(code)
  /** @type {number[][]} */
  const sourceLineStarts = []
  /**
   * The text of the source that an offset of the code maps to, and the offset there: undefined when the
   * offset maps to nothing, null when the map has no text for the position.
   *
   * @param {number} offset
   * @returns {{ text: string, offset: number } | null | undefined}
   */
  const mapToSource = offset => {
    const line = lineAt(lineStarts, offset)
    const mapped = mapper.mapPosition(line, offset - lineStarts[line - 1])
    if (mapped === undefined) return
    const text = contents[mapped.source]
    if (typeof text !== 'string') return null
    sourceLineStarts[mapped.source] ??= getNewlineStarts(text)
    const lineStart = sourceLineStarts[mapped.source][mapped.line - 1]
    return lineStart === undefined ? null : { text, offset: lineStart + mapped.column }
  }
  for (const { node, member } of getTopLevelFunctions(program)) {
    const start = mapToSource(node.start)
    if (start === undefined) {
      const startLine = lineAt(lineStarts, node.start)
      const endLine = lineAt(lineStarts, node.end)
      const startColumn = node.start - lineStarts[startLine - 1]
      if (mapper.hasMappingBetween(startLine, startColumn, endLine, node.end - lineStarts[endLine - 1])) return true
      continue
    }
    if (start === null) return true
    const { text } = start
    let functionStart = -1
    if (member === undefined) {
      FUNCTION_START.lastIndex = start.offset
      const match = FUNCTION_START.exec(text)
      if (match !== null) functionStart = start.offset + (match[1]?.length ?? 0)
    } else if (text[start.offset] === '(') {
      functionStart = start.offset
    } else {
      // A method starts at its parameters, which a compiler can map to the key or to a modifier before them.
      const header = mapToSource(member.start)
      const headerText = code.slice(member.start, node.start)
      if (header?.text === text && text.startsWith(headerText, header.offset)) {
        functionStart = skipTrivia(text, header.offset + headerText.length)
        if (text[functionStart] !== '(') functionStart = -1
      }
    }
    if (functionStart === -1) return true
    const body = mapToSource(node.body.start)
    if (body === undefined) continue
    if (body === null || body.text !== text) return true
    if (body.offset === start.offset) continue
    if (body.offset <= functionStart) return true
    let isBodyInSource
    if (node.body.type === 'BlockStatement') {
      BLOCK_BODY_START.lastIndex = body.offset
      isBodyInSource = BLOCK_BODY_START.test(text)
    } else {
      // The body of an arrow can start with a binding that the compiler renamed.
      isBodyInSource = ARROW_BODY_START.test(text.slice(functionStart, body.offset))
    }
    if (!isBodyInSource) return true
  }
  return false
}

/**
 * The functions of a program that no other function contains and whose bodies get probes, each with the
 * method or accessor definition that it is the value of.
 *
 * @param {object} program
 * @returns {Array<{ node: object, member: object | undefined }>}
 */
function getTopLevelFunctions (program) {
  /** @type {Array<{ node: object, member: object | undefined }>} */
  const functions = []
  // A program gives every node of a type the same fields, apart from fields that never hold a node, such as a
  // literal's `regex`: the fields of the first node of a type that hold no string, number or boolean are the
  // fields to look in for all of them.
  /** @type {Map<string, string[]>} */
  const keysByType = new Map()
  /**
   * @param {object} node
   * @param {object | undefined} member
   * @param {object[] | undefined} skipped
   */
  const visit = (node, member, skipped) => {
    const type = node.type
    if (FUNCTION_TYPES.has(type)) {
      if (!skipped?.includes(node)) functions.push({ node, member })
      return
    }
    let keys = keysByType.get(type)
    if (keys === undefined) {
      keys = Object.keys(node).filter(key => {
        const kind = typeof node[key]
        return kind !== 'string' && kind !== 'number' && kind !== 'boolean'
      })
      keysByType.set(type, keys)
    }
    const isMember = type === 'MethodDefinition' || (type === 'Property' && (node.method || node.kind !== 'init'))
    for (const key of keys) {
      const value = node[key]
      if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item?.type === 'string') visit(item, undefined, skipped)
        }
      } else if (typeof value?.type === 'string') {
        visit(value, isMember && key === 'value' ? node : undefined, skipped)
      }
    }
  }
  for (const statement of program.body) {
    if (!isViteExportDefinition(statement)) visit(statement, undefined, getCommonJsExportFunctions(statement))
  }
  return functions
}

class Instrumenter {
  /**
   * @param {string} code
   * @param {object} program
   * @param {InstrumentOptions} options
   */
  constructor (code, program, { moduleKey = '', sources = [null], mapPosition, isSourceInitialiser }) {
    this.code = code
    this.program = program
    this.moduleKey = moduleKey
    this.sources = sources
    this.mapPosition = mapPosition
    this.isSourceInitialiser = isSourceInitialiser
    this.prefix = choosePrefix(code)
    // Source maps count lines by `\n` alone.
    this.lineStarts = mapPosition ? getNewlineStarts(code) : getLineStarts(code)

    /** @type {Map<number, number>} */
    this.slotByKey = new Map()
    // The offsets between which the last slot found holds, for positions in initialiser code or not.
    this.lastStart = 0
    this.lastEnd = 0
    this.lastInit = false
    this.lastSlot = 0
    /** @type {Array<Slot & { probed: boolean }>} */
    this.slots = []
    /** @type {object[]} */
    this.points = []
    /** @type {object[]} */
    this.edits = []
    /** @type {Array<{ node: object, where: number }>} */
    this.expressionStatements = []
    this.syntheticNames = 0
    this.sequence = 0
    this.unprobed = 0

    // Whether positions being visited are initialiser code.
    this.init = true
    // Slot -> segment in which a probe for it has run on every path; `undo` restores it.
    /** @type {Map<number, number>} */
    this.done = new Map()
    /** @type {number[]} */
    this.undo = []
    this.segments = 0
    this.segment = 0
    // The segment an activation starts in; a probe point in any other segment follows a resumption.
    this.entrySegment = 0
    /** @type {WeakSet<object>} functions that run as a job of their own */
    this.jobFunctions = new WeakSet()
    /** @type {WeakSet<object>} functions a compiler added to define exports, whose bodies get no probes */
    this.exportDefinitionFunctions = new WeakSet()
    // The open credit point: probes attached to it run at an instant that is control-equivalent to
    // the current one. `latent` realizes the instant right after the last expression that may throw.
    this.point = null
    this.latent = null
    /** @type {Array<{ slot: number, costly: object | null }>} */
    this.pending = []
    // Inside the spine of an optional chain: the first conditional snapshot, or null.
    this.chain = null
    this.inChain = false
    this.inWith = 0
    /** @type {number[] | undefined} the offsets of SUSPENSION_KEYWORD in the code, once a loop needs them */
    this.suspensionKeywords = undefined
  }

  run () {
    const { program, code } = this
    const body = program.body
    const directives = countDirectives(body, code)
    let headerOffset = code.startsWith('#!') ? getHashbangEnd(code) : 0
    if (directives > 0) headerOffset = body[directives - 1].end
    this.headerOffset = headerOffset

    this.activation(() => {
      this.init = true
      const opener = { kind: 'prefix', at: headerOffset }
      this.scopeEntry(body, directives, opener)
      this.statements(body, directives, headerOffset)
    })

    if (this.points.length === 0) return
    this.emit()
    this.guardStatementStarts()
    let wordCount = 0
    for (let slot = this.slots.length - 1; slot >= 0; slot--) {
      if (this.slots[slot].probed) {
        wordCount = Math.floor(slot / SLOTS_PER_WORD) + 1
        break
      }
    }
    this.edits.push({
      at: headerOffset,
      end: headerOffset,
      rank: -1,
      text: this.header(wordCount),
      spanStart: 0,
      spanEnd: 0,
      sub: 0,
      sequence: -1,
    })
    return {
      code: applyEdits(code, this.edits),
      slots: this.slots.map(({ source, line, init }) => ({ source, line, init })),
      unprobed: this.unprobed,
    }
  }

  // --- Positions and credit points ---

  slotAt (offset) {
    const codeInit = this.init
    // Most positions are on the line of the position before them, and in the same mapped segment.
    if (offset >= this.lastStart && offset < this.lastEnd && codeInit === this.lastInit) return this.lastSlot
    let init = codeInit
    let source = 0
    let line = lineAt(this.lineStarts, offset)
    let start = this.lineStarts[line - 1]
    let end = this.lineStarts[line] ?? Infinity
    if (this.mapPosition) {
      const column = offset - start
      const mapped = this.mapPosition(line, column)
      if (mapped === undefined) return UNMAPPED
      source = mapped.source
      line = mapped.line
      end = Math.min(end, start + (mapped.end ?? column + 1))
      start += mapped.start ?? column
      // A compiler can move code between the module's top level and functions, such as a class into a
      // function it calls at once: the source says what is initialiser code. Every position of a mapped
      // segment maps to the same place, so the segment's slot stands.
      if (this.isSourceInitialiser !== undefined && mapped.column !== undefined) {
        init = this.isSourceInitialiser(source, line, mapped.column, codeInit) ?? codeInit
      }
    }
    const key = (source * 4_194_304 + line) * 2 + (init ? 1 : 0)
    let slot = this.slotByKey.get(key)
    if (slot === undefined) {
      slot = this.slots.length
      this.slots.push({ source, line, init, probed: false })
      this.slotByKey.set(key, slot)
    }
    this.lastStart = start
    this.lastEnd = end
    this.lastInit = codeInit
    this.lastSlot = slot
    return slot
  }

  /**
   * Records the position of `node`, which begins now.
   *
   * @param {object} node
   * @param {object | null} [cheap] realizes the current instant
   * @param {object | null} [costly] realizes it, at a price: used only when nothing else does
   */
  position (node, cheap, costly) {
    const slot = this.slotAt(node.start)
    if (slot === UNMAPPED || this.isDone(slot)) return
    if (this.point === null) {
      const opener = cheap ?? this.latent
      if (opener === null || opener === undefined) {
        this.pending.push({ slot, costly: costly ?? null })
        return
      }
      this.open(opener)
    }
    this.attach(slot)
  }

  isDone (slot) {
    return this.done.get(slot) === this.segment
  }

  markDone (slot) {
    this.undo.push(slot, this.done.get(slot) ?? -1)
    this.done.set(slot, this.segment)
  }

  attach (slot) {
    if (this.isDone(slot)) return
    this.point.slots.push(slot)
    this.slots[slot].probed = true
    this.markDone(slot)
  }

  open (opener) {
    const point = { opener, slots: [], touch: 0 }
    this.points.push(point)
    this.point = point
    this.latent = null
    if (!this.isDone(TOUCHED)) {
      point.touch = this.segment === this.entrySegment ? TOUCH_IF_CLEAR : TOUCH_ALWAYS
      this.markDone(TOUCHED)
    }
    const pending = this.pending
    if (pending.length > 0) {
      this.pending = []
      for (const { slot } of pending) this.attach(slot)
    }
  }

  // Positions waiting for a place get one now, before control can leave the current instant.
  flush () {
    const pending = this.pending
    if (pending.length === 0) return
    for (const { costly } of pending) {
      if (costly !== null) {
        this.open(costly)
        return
      }
    }
    this.unprobed += pending.length
    this.pending = []
  }

  // Something that may throw just ran: later code is not control-equivalent to earlier code.
  unsafe () {
    this.flush()
    this.point = null
    this.latent = null
  }

  snapshot () {
    return { undo: this.undo.length, segment: this.segment }
  }

  restore (snapshot) {
    if (this.segment !== snapshot.segment) {
      // A resumption happened since: nothing is known to have run in the current window.
      this.segment = ++this.segments
      return
    }
    this.rollback(snapshot.undo)
  }

  rollback (length) {
    const { undo, done } = this
    while (undo.length > length) {
      const previous = undo.pop()
      const slot = undo.pop()
      if (previous === -1) done.delete(slot)
      else done.set(slot, previous)
    }
  }

  // Entry to code that runs only on some paths.
  branch () {
    this.unsafe()
    return this.snapshot()
  }

  merge (snapshot) {
    this.unsafe()
    this.restore(snapshot)
  }

  // Code after this point may run in a later window.
  suspend () {
    this.unsafe()
    this.segment = ++this.segments
  }

  /**
   * Whether `node` awaits or yields, not counting nested functions. Only code that has a suspension keyword
   * between its start and its end is walked to find out.
   *
   * @param {object | null | undefined} node
   */
  suspends (node) {
    if (!node) return false
    const code = this.code
    let keywords = this.suspensionKeywords
    if (keywords === undefined) {
      keywords = []
      SUSPENSION_KEYWORD.lastIndex = 0
      for (let match = SUSPENSION_KEYWORD.exec(code); match !== null; match = SUSPENSION_KEYWORD.exec(code)) {
        keywords.push(match.index)
      }
      this.suspensionKeywords = keywords
    }
    // The first keyword at or after the start of the node.
    let low = 0
    let high = keywords.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (keywords[middle] < node.start) low = middle + 1
      else high = middle
    }
    return low < keywords.length && keywords[low] < node.end && containsSuspension(node)
  }

  /**
   * @param {() => void} walk
   * @param {boolean} [isJob] whether the activation starts a job of its own
   */
  activation (walk, isJob = false) {
    const saved = {
      init: this.init,
      segment: this.segment,
      entrySegment: this.entrySegment,
      point: this.point,
      latent: this.latent,
      pending: this.pending,
      undo: this.undo.length,
      chain: this.chain,
      inChain: this.inChain,
    }
    this.segment = ++this.segments
    this.entrySegment = isJob ? -1 : this.segment
    this.point = null
    this.latent = null
    this.pending = []
    this.chain = null
    this.inChain = false
    walk()
    this.flush()
    this.rollback(saved.undo)
    this.init = saved.init
    this.segment = saved.segment
    this.entrySegment = saved.entrySegment
    this.point = saved.point
    this.latent = saved.latent
    this.pending = saved.pending
    this.chain = saved.chain
    this.inChain = saved.inChain
  }

  // --- Statements ---

  // Function declarations, and directives, count when their scope is entered.
  scopeEntry (list, directives, opener) {
    for (let i = 0; i < list.length; i++) {
      const statement = list[i]
      if (i < directives) {
        this.position(statement, opener)
        this.position(statement.expression, opener)
      } else {
        const declaration = getFunctionDeclaration(statement)
        if (declaration !== undefined) {
          this.position(declaration, opener)
          this.functionBody(declaration)
        }
      }
    }
  }

  statements (list, from, floor) {
    const isProgram = list === this.program.body
    for (let i = from; i < list.length; i++) {
      const statement = list[i]
      if (isProgram && isModuleDeclaration(statement)) {
        this.moduleDeclaration(statement, { kind: 'prefix', at: listInsertOffset(this.code, statement.start, floor) })
      } else if (statement.type !== 'FunctionDeclaration' && !(isProgram && isViteExportDefinition(statement))) {
        // Code with no source map is its own source, so a getter in it is code of that file.
        if (isProgram && this.mapPosition !== undefined) this.skipExportGetters(statement)
        this.statement(statement, { kind: 'prefix', at: listInsertOffset(this.code, statement.start, floor) }, LIST)
      }
      floor = statement.end
    }
  }

  /**
   * Leaves without probes the bodies of the functions that a compiler to CommonJS added to define exports
   * through getters. A getter returns a binding of the module, and an importer runs it each time it reads
   * the export, but reading an export runs no code of the source. The statement itself keeps its probes:
   * it runs while the module initialises, and stands for the export or the re-export of the source.
   *
   * @param {object} statement a statement of the program
   */
  skipExportGetters (statement) {
    const functions = getCommonJsExportFunctions(statement)
    if (functions === undefined) return
    for (const node of functions) this.exportDefinitionFunctions.add(node)
  }

  // An import or export declaration of a module. Imports, re-exports and export lists run no code, and
  // exported function declarations count when the module body starts. Probes add no binding next to an
  // exported one, which would export it too.
  moduleDeclaration (node, opener) {
    const declaration = node.declaration
    if (!declaration || declaration.type === 'FunctionDeclaration') return
    if (declaration.type === 'VariableDeclaration') {
      this.variableDeclaration(declaration, opener, true)
    } else if (declaration.type === 'ClassDeclaration') {
      this.statement(declaration, opener, LIST)
    } else {
      // `export default` of an expression, which names an anonymous function or class `default`.
      this.position(node, opener)
      if (isAnonymousFunctionDefinition(declaration)) {
        this.namedValue(declaration, opener, { kind: 'named', node: declaration, name: '"default"' })
      } else {
        this.expression(declaration, true, opener)
      }
    }
  }

  // A statement in a place that takes a single statement, like an if branch or a loop body.
  slotStatement (statement) {
    if (statement.type === 'BlockStatement') {
      this.block(statement)
    } else {
      this.statement(statement, { kind: 'slot', node: statement }, SLOT)
    }
  }

  block (node) {
    const opener = { kind: 'prefix', at: node.start + 1 }
    this.position(node, opener)
    this.scopeEntry(node.body, 0, opener)
    this.statements(node.body, 0, node.start + 1)
  }

  abrupt () {
    this.unsafe()
  }

  statement (node, opener, where) {
    switch (node.type) {
      case 'ExpressionStatement':
        this.expressionStatements.push({ node, where })
        this.position(node, opener)
        this.expression(node.expression, false, opener)
        return
      case 'VariableDeclaration':
        this.variableDeclaration(node, opener)
        return
      case 'FunctionDeclaration':
        // Only in a statement slot (sloppy-mode `if (a) function f () {}`).
        this.position(node, opener)
        this.functionBody(node)
        return
      case 'ClassDeclaration':
        this.position(node, opener)
        this.classBody(node)
        return
      case 'BlockStatement':
        this.block(node)
        return
      case 'EmptyStatement':
      case 'DebuggerStatement':
        this.position(node, opener)
        return
      case 'ReturnStatement':
      case 'ThrowStatement':
        this.position(node, opener)
        if (node.argument) this.expression(node.argument, true, opener)
        this.abrupt()
        return
      case 'BreakStatement':
      case 'ContinueStatement':
        this.position(node, opener)
        this.abrupt()
        return
      case 'IfStatement': {
        this.position(node, opener)
        this.expression(node.test, true, opener)
        let snapshot = this.branch()
        this.slotStatement(node.consequent)
        this.merge(snapshot)
        if (node.alternate) {
          snapshot = this.branch()
          this.slotStatement(node.alternate)
          this.merge(snapshot)
        }
        return
      }
      case 'WhileStatement': {
        this.position(node, opener)
        if (this.suspends(node)) this.suspend()
        this.expression(node.test, true, null)
        const snapshot = this.branch()
        this.slotStatement(node.body)
        this.merge(snapshot)
        return
      }
      case 'DoWhileStatement': {
        this.position(node, opener)
        if (this.suspends(node)) this.suspend()
        const snapshot = this.snapshot()
        this.slotStatement(node.body)
        this.unsafe()
        this.expression(node.test, true, null)
        this.merge(snapshot)
        return
      }
      case 'ForStatement': {
        this.position(node, opener)
        if (node.init) {
          if (node.init.type === 'VariableDeclaration') {
            this.variableDeclaration(node.init, opener)
          } else {
            this.expression(node.init, true, opener)
          }
        }
        if (this.suspends(node.test) || this.suspends(node.update) || this.suspends(node.body)) {
          this.suspend()
        }
        if (node.test) this.expression(node.test, true, null)
        const snapshot = this.branch()
        this.slotStatement(node.body)
        if (node.update) {
          this.unsafe()
          this.expression(node.update, true, null)
        }
        this.merge(snapshot)
        return
      }
      case 'ForInStatement':
      case 'ForOfStatement': {
        this.position(node, opener)
        this.expression(node.right, true, opener)
        this.unsafe()
        if (node.await || this.suspends(node.left) || this.suspends(node.body)) this.suspend()
        const snapshot = this.branch()
        const left = node.left
        if (left.type === 'VariableDeclaration') {
          // Bound on each iteration, where no probe can go: it counts with the body when only a name
          // is bound, and through other positions on its line otherwise.
          this.position(left, null)
          for (const declarator of left.declarations) {
            this.pattern(declarator.id, false)
            if (declarator.init) this.expression(declarator.init, true, null)
          }
        } else {
          this.pattern(left, true)
        }
        this.slotStatement(node.body)
        this.merge(snapshot)
        return
      }
      case 'LabeledStatement': {
        this.position(node, opener)
        const snapshot = this.snapshot()
        this.statement(node.body, opener, LABEL)
        this.merge(snapshot)
        return
      }
      case 'SwitchStatement':
        this.switchStatement(node, opener)
        return
      case 'TryStatement': {
        this.position(node, opener)
        const snapshot = this.snapshot()
        this.block(node.block)
        if (node.handler) {
          this.unsafe()
          this.restore(snapshot)
          if (node.handler.param) this.pattern(node.handler.param, false)
          this.block(node.handler.body)
        }
        this.unsafe()
        this.restore(snapshot)
        if (node.finalizer) {
          this.block(node.finalizer)
          this.unsafe()
        }
        return
      }
      case 'WithStatement':
        this.position(node, opener)
        this.expression(node.object, true, opener)
        this.unsafe()
        this.inWith++
        this.slotStatement(node.body)
        this.inWith--
        return
      default:
        throw new Error(`Unsupported statement ${node.type}`)
    }
  }

  variableDeclaration (node, opener, isExported = false) {
    this.position(node, opener)
    const declarations = node.declarations
    for (let i = 0; i < declarations.length; i++) {
      const declarator = declarations[i]
      const init = declarator.init
      if (init) {
        const cheap = i === 0 ? opener : null
        if (declarator.id.type === 'Identifier' && isAnonymousFunctionDefinition(init)) {
          const costly = isExported
            ? { kind: 'named', node: init, name: JSON.stringify(declarator.id.name) }
            : { kind: 'declarator', node: declarator }
          this.namedValue(init, cheap, costly)
        } else {
          this.expression(init, true, cheap)
        }
      }
      this.pattern(declarator.id, false)
    }
  }

  switchStatement (node, opener) {
    this.position(node, opener)
    this.expression(node.discriminant, true, opener)
    // Function declarations of the case block count when it is entered, after the discriminant.
    for (const switchCase of node.cases) this.scopeEntry(switchCase.consequent, 0, null)
    const snapshot = this.snapshot()
    let first = true
    for (const switchCase of node.cases) {
      if (!switchCase.test) continue
      // A test runs only when no earlier one matched.
      if (!first) this.unsafe()
      first = false
      this.expression(switchCase.test, true, null)
    }
    for (const switchCase of node.cases) {
      this.unsafe()
      this.restore(snapshot)
      const colon = skipTrivia(this.code, switchCase.test ? switchCase.test.end : switchCase.start + 7)
      this.statements(switchCase.consequent, 0, colon + 1)
    }
    this.unsafe()
    this.restore(snapshot)
  }

  // --- Functions and classes ---

  // A function or arrow expression, a method value or a declaration's body: `node` counts when the
  // closure is created; its parameters and body run in an activation of their own.
  functionNode (node, cheap, costly) {
    this.position(node, cheap, costly)
    this.functionBody(node)
  }

  functionBody (node) {
    if (this.exportDefinitionFunctions.has(node)) return
    this.activation(() => {
      this.init = false
      for (const param of node.params) this.pattern(param, false)
      // A generator's body starts at the first next(), not when it is called.
      if (node.generator) this.suspend()
      const body = node.body
      if (body.type === 'BlockStatement') {
        const directives = countDirectives(body.body, this.code)
        const at = directives > 0 ? body.body[directives - 1].end : body.start + 1
        const opener = { kind: 'prefix', at }
        this.position(body, opener)
        this.scopeEntry(body.body, directives, opener)
        this.statements(body.body, directives, at)
      } else {
        this.expression(body, true, null)
      }
    }, this.jobFunctions.has(node))
  }

  // An anonymous function or class whose name comes from where it is defined: wrapping it would
  // change its name, so it counts through `cheap`, the open point, or `costly`.
  namedValue (node, cheap, costly) {
    if (node.type === 'ClassExpression') {
      this.position(node, cheap, costly)
      this.classBody(node)
    } else {
      this.functionNode(node, cheap, costly)
    }
  }

  // The class's own position has been recorded; this evaluates its definition.
  classBody (node) {
    const initialiser = this.init
    const elements = node.body.body
    if (node.superClass) {
      this.expression(node.superClass, true, null)
    }
    // A constructor or private method header has no key to probe in: it counts once `extends` has
    // been evaluated, or when the definition starts.
    for (const element of elements) {
      if (element.type === 'MethodDefinition' && hasHeaderWithoutKey(element)) this.position(element.value, null)
    }
    if (node.superClass) this.unsafe()

    for (const element of elements) {
      if (element.type === 'MethodDefinition') {
        if (hasHeaderWithoutKey(element)) {
          this.functionBody(element.value)
          continue
        }
        if (element.computed) {
          // The header counts when the definition reaches the element, before its key.
          const opener = { kind: 'wrap', node: element.key }
          this.position(element.value, opener)
          this.expression(element.key, true, opener)
        } else {
          this.position(element.value, null, { kind: 'methodKey', node: element.key })
        }
        this.functionBody(element.value)
      } else if (isField(element) && element.computed) {
        this.expression(element.key, true, null)
      }
    }

    // Static fields and blocks run in order once the class is defined.
    for (const element of elements) {
      if (element.type === 'StaticBlock') {
        this.init = initialiser
        const at = skipTrivia(this.code, element.start + 6) + 1
        const opener = { kind: 'prefix', at }
        this.scopeEntry(element.body, 0, opener)
        this.statements(element.body, 0, at)
      } else if (isField(element) && element.static && element.value) {
        this.init = initialiser
        this.fieldValue(element)
      }
    }
    this.init = initialiser

    // Instance fields run at construction.
    const fields = elements.filter(element => isField(element) && !element.static && element.value)
    if (fields.length > 0) {
      this.activation(() => {
        this.init = false
        for (const field of fields) this.fieldValue(field)
      })
    }
  }

  fieldValue (element) {
    const value = element.value
    if (isAnonymousFunctionDefinition(value)) {
      this.namedValue(value, null, { kind: 'field', node: element })
    } else {
      this.expression(value, true, null)
    }
  }

  // --- Expressions ---

  /**
   * Evaluates an expression.
   *
   * @param {object} node
   * @param {boolean} wrapOk whether the node may be wrapped in parentheses with probes, which also
   *   allows a probe right after it
   * @param {object | null} opener realizes the instant at which the node begins
   */
  expression (node, wrapOk, opener) {
    if (opener === null && wrapOk) opener = { kind: 'wrap', node }
    const inChain = this.inChain
    if (node.type !== 'MemberExpression' && node.type !== 'CallExpression') this.inChain = false
    this.evaluate(node, wrapOk, opener)
    this.inChain = inChain
    if (this.point === null) this.latent = wrapOk ? { kind: 'after', node } : null
  }

  evaluate (node, wrapOk, opener) {
    switch (node.type) {
      case 'Identifier':
      case 'ThisExpression':
      case 'Super':
        this.position(node, opener)
        this.unsafe()
        return
      case 'Literal':
        this.position(node, opener)
        return
      case 'TemplateLiteral':
        this.position(node, opener)
        for (const expression of node.expressions) {
          this.expression(expression, true, null)
          this.unsafe()
        }
        return
      case 'TaggedTemplateExpression':
        this.position(node, opener)
        // Wrapping a member tag would lose its `this`; inside `with`, so would wrapping a name.
        this.expression(node.tag, node.tag.type !== 'MemberExpression' && this.inWith === 0, opener)
        // The template counts once the tag has been evaluated; its first substitution follows at once.
        this.position(node.quasi, null)
        for (const expression of node.quasi.expressions) this.expression(expression, true, null)
        this.unsafe()
        return
      case 'ArrayExpression':
        this.position(node, opener)
        for (const element of node.elements) {
          if (element === null) continue
          if (element.type === 'SpreadElement') {
            this.expression(element.argument, true, null)
            this.unsafe()
          } else {
            this.expression(element, true, null)
          }
        }
        return
      case 'ObjectExpression':
        this.position(node, opener)
        this.objectProperties(node)
        return
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        this.functionNode(node, opener, null)
        return
      case 'ClassExpression':
        this.position(node, opener)
        this.classBody(node)
        return
      case 'MemberExpression':
        this.member(node, wrapOk, opener, true)
        return
      case 'ChainExpression': {
        this.position(node, opener)
        const chain = this.chain
        this.chain = null
        this.inChain = true
        this.expression(node.expression, false, opener)
        this.inChain = false
        if (this.chain !== null) this.merge(this.chain)
        this.chain = chain
        return
      }
      case 'CallExpression':
        this.call(node, opener)
        return
      case 'NewExpression':
        this.position(node, opener)
        this.expression(node.callee, true, opener)
        this.arguments(node.arguments)
        this.unsafe()
        return
      case 'ImportExpression':
        this.position(node, opener)
        this.expression(node.source, true, opener)
        if (node.options) this.expression(node.options, true, null)
        this.unsafe()
        return
      case 'UpdateExpression':
        this.position(node, opener)
        this.target(node.argument, opener, true)
        this.unsafe()
        return
      case 'UnaryExpression':
        this.unary(node, opener)
        return
      case 'BinaryExpression':
        this.position(node, opener)
        if (node.left.type === 'PrivateIdentifier') {
          this.position(node.left, opener)
        } else {
          this.expression(node.left, true, opener)
        }
        this.expression(node.right, true, null)
        if (node.operator !== '===' && node.operator !== '!==') this.unsafe()
        return
      case 'LogicalExpression': {
        this.position(node, opener)
        this.expression(node.left, true, opener)
        const snapshot = this.branch()
        this.expression(node.right, true, null)
        this.merge(snapshot)
        return
      }
      case 'ConditionalExpression': {
        this.position(node, opener)
        this.expression(node.test, true, opener)
        let snapshot = this.branch()
        this.expression(node.consequent, true, null)
        this.merge(snapshot)
        snapshot = this.branch()
        this.expression(node.alternate, true, null)
        this.merge(snapshot)
        return
      }
      case 'AssignmentExpression':
        this.assignment(node, opener)
        return
      case 'SequenceExpression': {
        this.position(node, opener)
        const expressions = node.expressions
        for (let i = 0; i < expressions.length; i++) this.expression(expressions[i], true, i === 0 ? opener : null)
        return
      }
      case 'YieldExpression':
      case 'AwaitExpression':
        this.position(node, opener)
        if (node.argument) this.expression(node.argument, true, opener)
        this.suspend()
        return
      case 'MetaProperty':
        return
      case 'ParenthesizedExpression':
        this.evaluate(node.expression, wrapOk, opener)
        return
      default:
        throw new Error(`Unsupported expression ${node.type}`)
    }
  }

  objectProperties (node) {
    for (const property of node.properties) {
      if (property.type === 'SpreadElement') {
        this.expression(property.argument, true, null)
        this.unsafe()
        continue
      }
      if (property.computed) this.expression(property.key, true, null)
      const value = property.value
      if (property.method || property.kind !== 'init') {
        this.functionNode(value, null, property.computed ? null : { kind: 'methodKey', node: property.key })
      } else if (property.shorthand) {
        this.position(value, { kind: 'shorthand', node: value })
        this.unsafe()
      } else if (isAnonymousFunctionDefinition(value) && !isProtoSetter(property)) {
        const opener = property.computed ? null : { kind: 'named', node: value, name: this.keyText(property.key) }
        this.namedValue(value, null, opener)
      } else {
        this.expression(value, true, null)
      }
    }
  }

  // The text of a non-computed key as an expression that evaluates to the property name.
  keyText (key) {
    if (key.type === 'Identifier') return JSON.stringify(key.name)
    return this.code.slice(key.start, key.end)
  }

  /**
   * @param {object} node a MemberExpression
   * @param {boolean} wrapOk
   * @param {object | null} opener
   * @param {boolean} read whether the property is read; false for an assignment target
   */
  member (node, wrapOk, opener, read) {
    this.position(node, opener)
    const object = node.object
    const inChain = this.inChain
    if (object.type === 'Super') {
      this.position(object, opener)
    } else {
      // Inside an optional chain, wrapping a part of the spine that holds an optional link would
      // stop the short-circuit from reaching the rest of the chain.
      const objectWrapOk = !(inChain && hasOptionalLink(object))
      this.inChain = inChain && (object.type === 'MemberExpression' || object.type === 'CallExpression')
      this.expression(object, objectWrapOk, opener)
      this.inChain = inChain
    }
    if (node.optional) this.optionalLink()
    const property = node.property
    if (node.computed) {
      this.inChain = false
      this.expression(property, true, null)
      this.inChain = inChain
    } else {
      this.position(property, this.propertyOpener(node, inChain))
    }
    if (read) this.unsafe()
  }

  // Realizes the instant right after a member's object is evaluated, before its property is read.
  propertyOpener (node, inChain) {
    if (node.property.type === 'Identifier') return { kind: 'keyed', node }
    const object = node.object
    if (node.optional || object.type === 'Super' || (inChain && hasOptionalLink(object))) return null
    return { kind: 'after', node: object }
  }

  // What follows an optional link runs only when it did not short-circuit, up to the chain's end.
  optionalLink () {
    if (this.chain === null) {
      this.chain = this.branch()
    } else {
      this.unsafe()
    }
  }

  call (node, opener) {
    this.position(node, opener)
    const callee = node.callee
    const inChain = this.inChain
    if (callee.type === 'Super') {
      this.position(callee, opener)
    } else if (callee.type === 'MemberExpression') {
      this.inChain = inChain
      this.member(callee, false, opener, true)
    } else {
      this.inChain = inChain && callee.type === 'CallExpression'
      this.expression(callee, false, opener)
    }
    this.inChain = false
    if (node.optional) this.optionalLink()
    if (startsJobs(callee)) {
      for (const argument of node.arguments) {
        if (argument.type === 'FunctionExpression' || argument.type === 'ArrowFunctionExpression') {
          this.jobFunctions.add(argument)
        }
      }
    }
    this.arguments(node.arguments)
    this.inChain = inChain
    this.unsafe()
  }

  arguments (list) {
    for (const argument of list) {
      if (argument.type === 'SpreadElement') {
        this.expression(argument.argument, true, null)
        this.unsafe()
      } else {
        this.expression(argument, true, null)
      }
    }
  }

  unary (node, opener) {
    this.position(node, opener)
    const argument = node.argument
    const operator = node.operator
    if (operator === 'delete' && argument.type === 'MemberExpression') {
      this.member(argument, false, opener, false)
    } else if ((operator === 'delete' || operator === 'typeof') && argument.type === 'Identifier') {
      this.position(argument, opener)
    } else {
      // `delete (probes, a?.b)` would delete nothing.
      this.expression(argument, !(operator === 'delete' && argument.type === 'ChainExpression'), opener)
    }
    if (operator !== '!' && operator !== 'void') this.unsafe()
  }

  // The target of an update or a compound assignment: its reference is evaluated, then read. An
  // identifier is a position only as the operand of an update.
  target (node, opener, update) {
    if (node.type === 'MemberExpression') {
      this.member(node, false, opener, false)
    } else if (update && node.type === 'Identifier') {
      this.position(node, opener)
    }
    this.unsafe()
  }

  assignment (node, opener) {
    this.position(node, opener)
    const { left, right, operator } = node
    if (left.type === 'ObjectPattern' || left.type === 'ArrayPattern') {
      // The value is evaluated before the pattern.
      this.expression(right, true, opener)
      this.unsafe()
      this.pattern(left, true)
      return
    }
    if (operator === '=') {
      if (left.type === 'MemberExpression') {
        this.member(left, false, opener, false)
        this.expression(right, true, null)
      } else if (isAnonymousFunctionDefinition(right)) {
        this.namedValue(right, opener, null)
      } else {
        this.expression(right, true, opener)
      }
      this.unsafe()
      return
    }
    this.target(left, opener, false)
    if (operator === '&&=' || operator === '||=' || operator === '??=') {
      const snapshot = this.branch()
      if (left.type === 'Identifier' && isAnonymousFunctionDefinition(right)) {
        this.namedValue(right, null, { kind: 'named', node: right, name: JSON.stringify(left.name) })
      } else {
        this.expression(right, true, null)
      }
      this.unsafe()
      this.merge(snapshot)
      return
    }
    this.expression(right, true, null)
    this.unsafe()
  }

  /**
   * A binding or assignment pattern, once its value is known.
   *
   * @param {object} node
   * @param {boolean} assign whether targets are assigned (true) or bound (false)
   */
  pattern (node, assign) {
    switch (node.type) {
      case 'Identifier':
        if (assign || this.inWith > 0) this.unsafe()
        return
      case 'MemberExpression':
        this.member(node, false, null, false)
        this.unsafe()
        return
      case 'ObjectPattern':
        this.unsafe()
        for (const property of node.properties) {
          if (property.type === 'RestElement') {
            this.pattern(property.argument, assign)
            continue
          }
          if (property.computed) this.expression(property.key, true, null)
          this.unsafe()
          this.pattern(property.value, assign)
        }
        return
      case 'ArrayPattern':
        this.unsafe()
        for (const element of node.elements) {
          if (element !== null) this.pattern(element, assign)
          this.unsafe()
        }
        return
      case 'RestElement':
        this.unsafe()
        this.pattern(node.argument, assign)
        return
      case 'AssignmentPattern': {
        const { left, right } = node
        if (left.type === 'MemberExpression') {
          this.member(left, false, null, false)
        }
        this.unsafe()
        const snapshot = this.branch()
        if (left.type === 'Identifier' && isAnonymousFunctionDefinition(right)) {
          this.namedValue(right, null, { kind: 'named', node: right, name: JSON.stringify(left.name) })
        } else {
          this.expression(right, true, null)
        }
        this.merge(snapshot)
        if (left.type === 'MemberExpression') this.unsafe()
        else this.pattern(left, assign)
        return
      }
      default:
        throw new Error(`Unsupported pattern ${node.type}`)
    }
  }

  // --- Output ---

  probeText (point) {
    const p = this.prefix
    let text = ''
    if (point.touch === TOUCH_IF_CLEAR) text = `${p}t||${p}r()`
    else if (point.touch === TOUCH_ALWAYS) text = `${p}r()`
    // Each word once, in the order of its first slot, with the bits of all its slots.
    const words = []
    const masks = []
    for (const slot of point.slots) {
      const word = Math.floor(slot / SLOTS_PER_WORD)
      const bit = 1 << (slot % SLOTS_PER_WORD)
      const index = words.indexOf(word)
      if (index === -1) {
        words.push(word)
        masks.push(bit)
      } else {
        masks[index] |= bit
      }
    }
    for (let i = 0; i < words.length; i++) text += `${text ? ',' : ''}${p}${words[i]}|=${masks[i]}`
    return text
  }

  insert (at, rank, text, node, sub = 0) {
    const spanStart = node ? node.start : at
    const spanEnd = node ? node.end : at
    this.edits.push({ at, end: at, rank, text, spanStart, spanEnd, sub, sequence: this.sequence++ })
  }

  replace (start, end, text) {
    const sequence = this.sequence++
    this.edits.push({ at: start, end, rank: RANK_REPLACE, text, spanStart: start, spanEnd: end, sub: 0, sequence })
  }

  emit () {
    const p = this.prefix
    for (const point of this.points) {
      if (point.slots.length === 0 && !point.touch) continue
      const probes = this.probeText(point)
      const { opener } = point
      const node = opener.node
      switch (opener.kind) {
        case 'prefix':
          this.insert(opener.at, RANK_PREFIX, `;${probes};`)
          break
        case 'slot':
          // Outside every edit on the statement's own expression.
          this.insert(node.start, RANK_OPENER, `{${probes};`, node, -1)
          this.insert(node.end, RANK_CLOSER, '}', node, 2)
          break
        case 'wrap':
          this.insert(node.start, RANK_OPENER, `(${probes},`, node)
          this.insert(node.end, RANK_CLOSER, ')', node, 1)
          break
        case 'after':
          this.insert(node.start, RANK_OPENER, `(${p}a(`, node, 1)
          this.insert(node.end, RANK_CLOSER, `,${probes}))`, node)
          break
        case 'keyed': {
          const property = node.property
          if (!node.optional) {
            const dot = this.dotBefore(node)
            this.replace(dot, dot + 1, ' ')
          }
          this.replace(property.start, property.end, `[(${probes},${JSON.stringify(property.name)})]`)
          break
        }
        case 'methodKey':
          this.replace(node.start, node.end, `[(${probes},${this.keyText(node)})]`)
          break
        case 'shorthand': {
          const key = node.name === '__proto__' ? '["__proto__"]' : node.name
          this.replace(node.start, node.end, `${key}:(${probes},${node.name})`)
          break
        }
        case 'declarator':
          this.insert(node.start, RANK_PREFIX, `${p}d${this.syntheticNames++}=(${probes},void 0),`)
          break
        case 'field': {
          const name = `${node.static ? 'static ' : ''}#${p}f${this.syntheticNames++}`
          this.insert(node.start, RANK_PREFIX, `;${name}=(${probes},void 0);`)
          break
        }
        case 'named':
          this.insert(node.start, RANK_OPENER, `(${probes},{[${opener.name}]:`, node)
          this.insert(node.end, RANK_CLOSER, `}[${opener.name}])`, node, 1)
          break
        default:
          throw new Error(`Unknown opener ${opener.kind}`)
      }
    }
  }

  // The `.` between a member's object and its property.
  dotBefore (node) {
    const code = this.code
    let i = node.object.end
    for (;;) {
      i = skipTrivia(code, i)
      if (code.charCodeAt(i) === 41) { // `)` closing a parenthesized object
        i++
        continue
      }
      return i
    }
  }

  // A statement that starts with an inserted `(` would continue the previous line's expression.
  guardStatementStarts () {
    const first = new Map()
    for (const edit of this.edits) {
      if (edit.at !== edit.end) continue
      const current = first.get(edit.at)
      if (current === undefined || compareEdits(edit, current) < 0) first.set(edit.at, edit)
    }
    for (const { node, where } of this.expressionStatements) {
      const edit = first.get(node.start)
      if (edit === undefined || edit.rank !== RANK_OPENER || edit.text[0] !== '(') continue
      if (where === LIST) {
        this.insert(node.start, RANK_PREFIX, ';')
      } else if (where === SLOT) {
        this.insert(node.start, RANK_OPENER, '{', { start: node.start, end: Infinity })
        this.insert(node.end, RANK_CLOSER, '}', { start: -Infinity, end: node.end })
      }
    }
  }

  // Declares the slot words and the module's function, which touches the module when called without
  // arguments and is the module's reader when the collector calls it. It is hoisted, so code that runs
  // before the header (hoisted functions called through a circular require) works. The first touch
  // gives the collector the module's key and slot table, and keeps the id it returns: the code does
  // not depend on the process that instrumented it, so it can be cached. The reader writes the module
  // id into `o[0]` and word `i` into `o[i + 1]`, clears the words, and returns the number of entries
  // it wrote. It returns 0 when it already ran for boundary `g`. Every module copy compiles the
  // header, and one function compiles faster than several.
  header (wordCount) {
    const p = this.prefix
    // The id has no initialiser, so the header keeps one that a touch before it set.
    let names = `${p}t=0,${p}g=0,${p}c,${p}m`
    let reader = `if(${p}g===g)return 0;${p}g=g;o[0]=${p}m;`
    let clear = ''
    for (let word = 0; word < wordCount; word++) {
      // Starting at 0 keeps `|=` on small integers.
      names += `,${p}${word}=0`
      reader += `o[${word + 1}]=${p}${word};`
      clear += `${p}${word}=`
      // A chain of assignments nests in the parser: a long one would overflow its stack.
      if (word % 100 === 99 || word === wordCount - 1) {
        reader += `${clear}0;`
        clear = ''
      }
    }
    reader += `${p}t=0;return ${wordCount + 1}`
    const touch = `var c=${p}c||(${p}c=${COLLECTOR_LOOKUP});if(c){if(${p}m===void 0)${p}m=c.define(` +
      `${this.describe()});${p}t=c.touch(${p}m,${p}r)}else ${p}t=1;return`
    // Passes a value on, so probes can run right after the expression that computes it.
    const identity = `function ${p}a(v){return v}`
    return `;var ${names};function ${p}r(o,g){if(o===void 0){${touch}}${reader}}${identity}`
  }

  // The arguments of the collector's `define`: the module key, the sources, the line of each slot,
  // and, when slots come from more than one source, the source of each slot.
  describe () {
    const { lines, sourceOfSlot } = encodeTable(this.slots)
    let text = `${JSON.stringify(this.moduleKey)},${JSON.stringify(this.sources)},"${lines}"`
    if (sourceOfSlot !== undefined) text += `,"${sourceOfSlot}"`
    return text
  }
}

/**
 * Whether a statement is one that Vite's module runner adds to define an export with a getter. Vite adds
 * these at the top of a module, where its source map may give them a line of the module, but they run no
 * code of it: the statement only defines the getter, and an importer runs the getter each time it reads
 * the export. From Vite 7 the statement is `__vite_ssr_exportName__("name", () => { ... })`; before, it is
 * `Object.defineProperty(__vite_ssr_exports__, "name", { ..., get(){ ... } })`.
 *
 * @param {object} statement a statement of the program
 */
function isViteExportDefinition (statement) {
  if (statement.type !== 'ExpressionStatement' || statement.expression.type !== 'CallExpression') return false
  const { callee, arguments: args } = statement.expression
  if (callee.type === 'Identifier') return callee.name === '__vite_ssr_exportName__'
  return isObjectMethod(callee, 'defineProperty') &&
    args[0]?.type === 'Identifier' && args[0].name === '__vite_ssr_exports__'
}

/**
 * The functions that a compiler to CommonJS adds in a statement that defines exports through getters that
 * return a binding, or undefined for any other statement:
 * - the getter of `Object.defineProperty(exports, "name", { enumerable: true, get: function () { return binding } })`,
 *   from SWC, TypeScript and Babel;
 * - the getters of `_export(exports, { get name () { return binding } })`, from SWC, which before 1.4 passes
 *   `name: function () { return binding }`;
 * - the getters of `__export(module_exports, { name: () => binding })`, from esbuild;
 * - for `export *`, the callback of `Object.keys(module).forEach(function (key) { if (...) return; ...;
 *   Object.defineProperty(exports, key, { enumerable: true, get: function () { return module[key] } }) })`,
 *   from Babel, which defines the getters while the module initialises.
 *
 * @param {object} statement a statement of the program
 * @returns {object[] | undefined}
 */
function getCommonJsExportFunctions (statement) {
  if (statement.type !== 'ExpressionStatement' || statement.expression.type !== 'CallExpression') return
  const call = statement.expression
  const { callee, arguments: args } = call
  if (callee.type === 'Identifier') {
    if ((callee.name === '_export' || callee.name === '__export') && args.length === 2 &&
      args[0].type === 'Identifier' && args[1].type === 'ObjectExpression' && args[1].properties.length > 0 &&
      args[1].properties.every(isGetterProperty)) {
      return args[1].properties.map(property => property.value)
    }
    return
  }
  const getter = getExportGetter(call)
  if (getter !== undefined) return [getter]
  // Babel's `export *`
  if (callee.type !== 'MemberExpression' || callee.computed || callee.property.name !== 'forEach') return
  const keys = callee.object
  if (keys.type !== 'CallExpression' || !isObjectMethod(keys.callee, 'keys') || keys.arguments.length !== 1 ||
      keys.arguments[0].type !== 'Identifier' || args.length !== 1) {
    return
  }
  const callback = args[0]
  if (callback.type !== 'FunctionExpression' || callback.params.length !== 1 ||
      callback.params[0].type !== 'Identifier') {
    return
  }
  const body = callback.body.body
  for (let i = 0; i < body.length - 1; i++) {
    const guard = body[i]
    if (guard.type !== 'IfStatement' || guard.alternate || guard.consequent.type !== 'ReturnStatement' ||
        guard.consequent.argument) {
      return
    }
  }
  const last = body.at(-1)
  if (last?.type === 'ExpressionStatement' && last.expression.type === 'CallExpression' &&
    getExportGetter(last.expression, callback.params[0].name) !== undefined) {
    return [callback]
  }
}

/**
 * The getter of a call `Object.defineProperty(exports, name, { enumerable: true, get })` whose getter
 * returns a binding, or undefined for any other call.
 *
 * @param {object} call
 * @param {string} [key] the variable that holds the name; without it, the name is a string literal
 * @returns {object | undefined}
 */
function getExportGetter (call, key) {
  if (!isObjectMethod(call.callee, 'defineProperty') || call.arguments.length !== 3) return
  const [target, name, descriptor] = call.arguments
  if (target.type !== 'Identifier' || target.name !== 'exports' || descriptor.type !== 'ObjectExpression') return
  const isName = key === undefined
    ? name.type === 'Literal' && typeof name.value === 'string'
    : name.type === 'Identifier' && name.name === key
  if (!isName) return
  let getter
  for (const property of descriptor.properties) {
    if (property.type !== 'Property' || property.kind !== 'init' || property.computed || property.method) return
    const propertyName = property.key.type === 'Identifier' ? property.key.name : property.key.value
    if (propertyName === 'get' && getter === undefined && isFunctionNode(property.value) &&
      returnsBinding(property.value)) {
      getter = property.value
    } else if (propertyName !== 'enumerable' || property.value.type !== 'Literal' || property.value.value !== true) {
      return
    }
  }
  return getter
}

/**
 * Whether an object literal property is a getter that returns a binding, as `get name () { ... }` or as a
 * function value.
 *
 * @param {object} property
 */
function isGetterProperty (property) {
  if (property.type !== 'Property' || property.computed || property.method) return false
  if (property.kind === 'get') return returnsBinding(property.value)
  return property.kind === 'init' && isFunctionNode(property.value) && returnsBinding(property.value)
}

/**
 * @param {object} node
 */
function isFunctionNode (node) {
  return node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression'
}

/**
 * Whether a function takes no parameters and only returns a binding, `binding.name` or `binding[key]`.
 *
 * @param {object} node a function or arrow expression
 */
function returnsBinding (node) {
  if (node.params.length !== 0 || node.async || node.generator) return false
  const body = node.body
  if (body.type !== 'BlockStatement') return isBinding(body)
  return body.body.length === 1 && body.body[0].type === 'ReturnStatement' && body.body[0].argument !== null &&
    isBinding(body.body[0].argument)
}

/**
 * @param {object} node
 */
function isBinding (node) {
  if (node.type === 'Identifier') return true
  return node.type === 'MemberExpression' && !node.optional && node.object.type === 'Identifier' &&
    (!node.computed || node.property.type === 'Identifier' || node.property.type === 'Literal')
}

/**
 * Whether a node is `Object.name`.
 *
 * @param {object} node
 * @param {string} name
 */
function isObjectMethod (node, name) {
  return node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' &&
    node.object.name === 'Object' && node.property.name === name
}

/**
 * Whether functions passed to a call of `callee` run as a job of their own.
 *
 * @param {object} callee
 */
function startsJobs (callee) {
  if (callee.type === 'MemberExpression') {
    return !callee.computed && callee.property.type === 'Identifier' && JOB_METHODS.has(callee.property.name)
  }
  return callee.type === 'Identifier' && callee.name === 'queueMicrotask'
}

function compareEdits (a, b) {
  return a.at - b.at ||
    a.rank - b.rank ||
    (a.rank === RANK_CLOSER
      ? b.spanStart - a.spanStart || a.sub - b.sub
      : a.rank === RANK_OPENER ? b.spanEnd - a.spanEnd || a.sub - b.sub : 0) ||
    a.sequence - b.sequence
}

function applyEdits (code, edits) {
  edits.sort(compareEdits)
  let out = ''
  let last = 0
  for (const edit of edits) {
    if (edit.at < last) throw new Error('Overlapping edits')
    out += code.slice(last, edit.at) + edit.text
    last = edit.end
  }
  return out + code.slice(last)
}

function isField (element) {
  return element.type === 'PropertyDefinition' || element.type === 'AccessorProperty'
}

// A constructor or private method has no key to probe in.
function hasHeaderWithoutKey (method) {
  return method.kind === 'constructor' || method.key.type === 'PrivateIdentifier'
}

/**
 * @param {object} statement a statement of a function body or of the program
 * @returns {object | undefined} the function declaration it is or exports
 */
function getFunctionDeclaration (statement) {
  if (statement.type === 'FunctionDeclaration') return statement
  if ((statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration') &&
      statement.declaration?.type === 'FunctionDeclaration') {
    return statement.declaration
  }
}

/**
 * @param {object} statement a statement of the program
 */
function isModuleDeclaration (statement) {
  return statement.type === 'ImportDeclaration' || statement.type === 'ExportNamedDeclaration' ||
    statement.type === 'ExportDefaultDeclaration' || statement.type === 'ExportAllDeclaration'
}

function isAnonymousFunctionDefinition (node) {
  const type = node.type
  return type === 'ArrowFunctionExpression' ||
    ((type === 'FunctionExpression' || type === 'ClassExpression') && !node.id)
}

// `__proto__: value` sets the prototype and does not name the value.
function isProtoSetter (property) {
  const key = property.key
  return !property.computed && !property.shorthand &&
    ((key.type === 'Identifier' && key.name === '__proto__') || (key.type === 'Literal' && key.value === '__proto__'))
}

// Whether the spine of a chain part holds an optional link (`?.`).
function hasOptionalLink (node) {
  for (;;) {
    if (node.type === 'MemberExpression') {
      if (node.optional) return true
      node = node.object
    } else if (node.type === 'CallExpression') {
      if (node.optional) return true
      node = node.callee
    } else {
      return false
    }
  }
}

// Number of leading statements that form a directive prologue, like 'use strict'.
function countDirectives (statements, code) {
  let count = 0
  while (count < statements.length) {
    const statement = statements[count]
    if (statement.type !== 'ExpressionStatement' || statement.expression.type !== 'Literal' ||
      typeof statement.expression.value !== 'string') {
      break
    }
    // A parenthesized string is an expression, not a directive.
    const quote = code.charCodeAt(statement.start)
    if (quote !== 39 && quote !== 34) break
    count++
  }
  return count
}

// A probe for a list statement goes right after the previous token when only whitespace sits
// between them, which keeps the statement's own columns, and right before the statement otherwise.
function listInsertOffset (code, start, floor) {
  for (let i = floor; i < start; i++) {
    const c = code.charCodeAt(i)
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) return start
  }
  return floor
}

// Offset of the first character after whitespace and comments.
function skipTrivia (code, offset) {
  while (offset < code.length) {
    const c = code.charCodeAt(offset)
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 0x20_28 || c === 0x20_29 || c === 0xA0 ||
      c === 0xFE_FF || c === 11 || c === 12) {
      offset++
    } else if (c === 47 && code.charCodeAt(offset + 1) === 47) {
      while (offset < code.length && !isLineBreak(code.charCodeAt(offset))) offset++
    } else if (c === 47 && code.charCodeAt(offset + 1) === 42) {
      const end = code.indexOf('*/', offset + 2)
      offset = end === -1 ? code.length : end + 2
    } else {
      break
    }
  }
  return offset
}

function isLineBreak (c) {
  return c === 10 || c === 13 || c === 0x20_28 || c === 0x20_29
}

function choosePrefix (code) {
  let prefix = '$dd$'
  let n = 0
  while (code.includes(prefix)) prefix = `$dd${++n}$`
  return prefix
}

// 1-based line of `offset`, given the offsets at which lines start.
function lineAt (starts, offset) {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (starts[middle] <= offset) low = middle
    else high = middle - 1
  }
  return low + 1
}

function getNewlineStarts (code) {
  const starts = [0]
  let index = code.indexOf('\n')
  while (index !== -1) {
    starts.push(index + 1)
    index = code.indexOf('\n', index + 1)
  }
  return starts
}

function getLineStarts (code) {
  // Most code ends its lines with `\n` alone, which is quicker to find.
  if (!/[\r\u2028\u2029]/.test(code)) return getNewlineStarts(code)
  const starts = [0]
  for (let i = 0; i < code.length; i++) {
    const c = code.charCodeAt(i)
    if (c === 10) {
      starts.push(i + 1)
    } else if (c === 13) {
      if (code.charCodeAt(i + 1) === 10) i++
      starts.push(i + 1)
    } else if (c === 0x20_28 || c === 0x20_29) {
      starts.push(i + 1)
    }
  }
  return starts
}

// The offset at which the line of a hashbang comment ends, with its line terminator.
function getHashbangEnd (code) {
  const terminator = /[\n\r\u2028\u2029]/.exec(code)
  if (terminator === null) return code.length
  const end = terminator.index + 1
  return code[terminator.index] === '\r' && code[end] === '\n' ? end + 1 : end
}

// Whether code awaits or yields, not counting nested functions.
function containsSuspension (node) {
  if (!node || typeof node !== 'object') return false
  if (Array.isArray(node)) {
    for (const item of node) {
      if (containsSuspension(item)) return true
    }
    return false
  }
  const type = node.type
  if (type === 'AwaitExpression' || type === 'YieldExpression') return true
  if (type === 'ForOfStatement' && node.await) return true
  if (FUNCTION_TYPES.has(type)) return false
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'range' || key === 'loc') continue
    const value = node[key]
    if (value && typeof value === 'object' && containsSuspension(value)) return true
  }
  return false
}

module.exports = { hasMovedTopLevelCode, instrument }
