'use strict'

const assert = require('node:assert/strict')

const { describe, it } = require('mocha')
const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

describe('Test Optimization declaration ranges', () => {
  /** @param {string} source */
  function lookup (source) {
    const readFileSync = sinon.stub().returns(source)
    const sourceLookup = proxyquire('../../src/ci-visibility/test-source', {
      'node:fs': { readFileSync },
    })
    return { ...sourceLookup, readFileSync }
  }

  it('limits changes to matching declarations and shares the index with source reporting', () => {
    const { getTestImpact, isTestImpacted, getTestSourceEnd, readFileSync } = lookup([
      'describe("group", () => {',
      '  it("one", () => {',
      '    work()',
      '  })',
      '  test.concurrent.each([',
      '    [1], [2]',
      '  ])("row %d", n => {',
      '    check(n)',
      '  })',
      '  specify("last", shared)',
      '})',
    ].join('\n'))
    const lines = [4, 10]
    assert.strictEqual(isTestImpacted('spec.js', undefined, { line: 2 }), false)
    assert.strictEqual(isTestImpacted('spec.js', [], undefined), false)
    sinon.assert.notCalled(readFileSync)
    const impact = getTestImpact('spec.js', lines)
    assert.deepStrictEqual(impact, { 2: true, 5: false, 7: false, 10: true })
    assert.strictEqual(isTestImpacted('spec.js', lines, { line: 5 }), false)
    assert.strictEqual(isTestImpacted('spec.js', lines, { line: 7 }), false)
    assert.strictEqual(isTestImpacted('spec.js', lines, { line: 2 }), true)
    assert.strictEqual(isTestImpacted('spec.js', lines, undefined), true)
    assert.strictEqual(isTestImpacted('spec.js', lines, { line: 100 }), true)
    assert.strictEqual(getTestSourceEnd('spec.js', 2), 4)
    for (const line of [5, 6, 8, 9]) {
      assert.deepStrictEqual(getTestImpact('spec.js', [line]), { 2: false, 5: true, 7: true, 10: false })
    }
    sinon.assert.calledOnce(readFileSync)
  })

  it('keeps file-wide impact for shared edits, even when a test also changed', () => {
    const { isTestImpacted } = lookup([
      'import { test } from "vitest"',
      'test.describe("suite", () => {',
      '  test("one", () => {})',
      '  test.beforeEach(() => setup())',
      '  test("two", () => {})',
      '})',
      'function setup () {}',
    ].join('\n'))
    for (const lines of [[0], [1], [2], [3, 4], [4], [5, 7]]) {
      assert.strictEqual(isTestImpacted('spec.js', lines, { line: 3 }), true)
      assert.strictEqual(isTestImpacted('spec.js', lines, { line: 5 }), true)
    }
  })

  it('keeps deleted shared hooks outside adjacent declarations but localizes deleted statements', () => {
    const { getTestImpact } = lookup('it("one", () => {\n  check()\n})\nit("two", fn)')
    assert.deepStrictEqual(getTestImpact('spec.js', [2.5]), { 1: true, 4: false })
    assert.deepStrictEqual(getTestImpact('spec.js', [3]), { 1: true, 4: false })
    assert.deepStrictEqual(getTestImpact('spec.js', [3.5]), {})
    assert.deepStrictEqual(getTestImpact('spec.js', [0]), {})
  })

  it('rejects shared code before, between or after declarations only on changed lines', () => {
    const { getTestImpact } = lookup([
      'beforeEach(setup); it("first", fn)',
      'it("second", fn); install(); it("third", fn)',
      'it("fourth", () => {',
      '  check()',
      '}); afterEach(cleanup)',
      'it("one", fn); it("two", fn);',
      'it("last", fn)',
    ].join('\n'))
    for (const line of [1, 2, 5]) assert.deepStrictEqual(getTestImpact('spec.js', [line]), {})
    assert.deepStrictEqual(getTestImpact('spec.js', [4]), { 1: false, 2: false, 3: true, 6: false, 7: false })
    assert.deepStrictEqual(getTestImpact('spec.js', [6]), { 1: false, 2: false, 3: false, 6: true, 7: false })
  })

  it('keeps Git LF positions separate from JavaScript source ranges', () => {
    for (const separator of ['\u2028', '\u2029', '\r']) {
      const { getTestImpact, getTestSourceEnd, getUnchangedTestTitles, isTestImpacted } = lookup([
        `const text = \`a${separator}b\``,
        'it("first", fn)',
        `it("second", () => {${separator}  check()`,
        '})',
        'it("third", fn)',
      ].join('\r\n'))
      const lines = [3]
      assert.strictEqual(getTestSourceEnd('spec.js', 4), 6)
      assert.deepStrictEqual(getTestImpact('spec.js', lines), { 3: false, 4: true, 7: false })
      assert.strictEqual(isTestImpacted('spec.js', lines, { line: 4 }, 'second'), true)
      assert.deepStrictEqual(getUnchangedTestTitles('spec.js', lines), { 3: 'first', 7: 'third' })
    }
  })

  it('does not rule tests out when the declaration is unknown or parsing fails', () => {
    for (const source of ['custom("one", fn)\nit("two", fn)', 'invalid syntax']) {
      const { isTestImpacted } = lookup(source)
      assert.strictEqual(isTestImpacted('spec.js', [1], { line: 2 }), true)
      assert.strictEqual(isTestImpacted('spec.js', [2], { line: 1 }), true)
    }
  })

  it('does not index an enclosing suite, a hook, or an arbitrary call as a test', () => {
    const { getTestSourceEnd } = lookup([
      'describe("suite", () => {',
      '  beforeEach(() => {})',
      '  it("one", () => {',
      '    check("one")',
      '  })',
      '})',
    ].join('\n'))
    assert.strictEqual(getTestSourceEnd('spec.js', 1), undefined)
    assert.strictEqual(getTestSourceEnd('spec.js', 2), undefined)
    assert.strictEqual(getTestSourceEnd('spec.js', 3), 5)
    assert.strictEqual(getTestSourceEnd('spec.js', 4), undefined)
  })

  it('recovers one original declaration shared by multiple suites without re-reading the file', () => {
    const { getTestDeclaration, getTestSourceEnd, readFileSync } = lookup([
      ...Array(101).fill(''),
      '    it("selected", async () => {',
      ...Array(12).fill('      check()'),
      '    })',
      ...Array(86).fill(''),
      '    describe("mouse use", () => {',
      '      it("mouse", () => {})',
      '    })',
    ].join('\n'))
    for (const line of [102, 202, 203]) {
      const original = getTestDeclaration('spec.js', line, 5, 'selected')
      assert.deepStrictEqual([original.line, original.endLine], [102, 115])
    }
    assert.strictEqual(getTestSourceEnd('spec.js', 202), undefined)
    assert.strictEqual(getTestSourceEnd('spec.js', 203, 7, 'selected'), undefined)
    assert.strictEqual(getTestDeclaration('spec.js', 203, 7, 'missing'), undefined)
    sinon.assert.calledOnce(readFileSync)
  })

  it('requires a matching call site for duplicate, computed, and parameterized titles', () => {
    const { getTestDeclaration, getTestSourceEnd } = lookup([
      'it("duplicate", fn)',
      'it.skip("duplicate", other)',
      'it(title, fn)',
      'test.each([1])("row %d", fn)',
      'const run = test.concurrent.each([1])',
      'run("named %d", fn)',
      'forEach([1]).it("case %d", fn)',
      // eslint-disable-next-line no-template-curly-in-string -- parsed as source, not evaluated here
      'it(`option ${value}`, fn)',
    ].join('\n'))
    assert.strictEqual(getTestDeclaration('spec.js', 99, 1, 'duplicate'), undefined)
    assert.strictEqual(getTestDeclaration('spec.js', 1, 1, 'computed'), undefined)
    assert.strictEqual(getTestSourceEnd('spec.js', 1, 1, 'duplicate'), 1)
    assert.strictEqual(getTestSourceEnd('spec.js', 2, 4, 'duplicate'), 2)
    assert.strictEqual(getTestSourceEnd('spec.js', 3, 1, 'computed'), 3)
    assert.strictEqual(getTestSourceEnd('spec.js', 4, 1, 'row 1'), 4)
    assert.strictEqual(getTestSourceEnd('spec.js', 5), undefined)
    assert.strictEqual(getTestSourceEnd('spec.js', 6, 1, 'named 1'), 6)
    assert.strictEqual(getTestSourceEnd('spec.js', 7, 14, 'case 1'), 7)
    assert.strictEqual(getTestSourceEnd('spec.js', 8, 1, 'option enabled'), 8)
    assert.strictEqual(getTestSourceEnd('spec.js', 4, 1, 'option enabled'), undefined)
    assert.strictEqual(getTestSourceEnd('spec.js', 8, 1, 'row 1'), undefined)
  })

  it('keeps expanded rows eligible when a generated location matches a literal sibling', () => {
    const { getTestDeclaration, getUnchangedTestTitles, isTestImpacted } = lookup([
      'test.each([1])("row %d", fn)',
      'test("row 1", other)',
      'test("literal", other)',
    ].join('\n'))
    assert.strictEqual(getTestDeclaration('spec.js', 99, 1, 'row 1'), undefined)
    assert.strictEqual(isTestImpacted('spec.js', [1], { line: 2 }, 'row 1'), true)
    assert.deepStrictEqual(getUnchangedTestTitles('spec.js', [1]), { 3: 'literal' })
    assert.deepStrictEqual(getUnchangedTestTitles('spec.js', [2]), { 3: 'literal' })
  })

  it('limits a changed table to names that can collide with its fixed prefix', () => {
    const { getTestImpact, getTestDeclarationLines, getUnchangedTestTitles, isTestImpacted } = lookup([
      'test.each([1, 2])("case %i", fn)',
      'test("case 1", fn)',
      'test("healthcheck", fn)',
      'test.each([2])("case alt %i", fn)',
      'test.each([3])("other %i", fn)',
      'test.each([4])("%i", fn)',
    ].join('\n'))
    const file = 'spec.js'
    const lines = [1]
    assert.strictEqual(isTestImpacted(file, lines, { line: 2 }, 'case 1'), true)
    assert.strictEqual(isTestImpacted(file, lines, { line: 3 }, 'healthcheck'), false)
    assert.strictEqual(isTestImpacted(file, lines, { line: 6 }, 'case 2'), true)
    const titles = getUnchangedTestTitles(file, lines, true)
    assert.strictEqual(titles[1], undefined)
    assert.strictEqual(titles[2], undefined)
    assert.strictEqual(titles[3], 'healthcheck')
    assert.strictEqual(titles[4], undefined)
    assert.strictEqual(titles[5].prefix, 'other ')
    const byTitle = getTestDeclarationLines(file, getTestImpact(file, lines))
    assert.strictEqual(byTitle.get('case 1'), undefined)
    assert.strictEqual(byTitle.get('healthcheck'), 3)
    assert.strictEqual(isTestImpacted(file, [6], { line: 3 }, 'healthcheck'), true)
    assert.deepStrictEqual(getUnchangedTestTitles(file, [6], true), {})
  })

  it('sends one row guard per unambiguous call site, retaining changed literal identities', () => {
    const { getUnchangedTestTitles } = lookup([
      'test.each([',
      '  1, 2',
      '])("row %i", fn)',
      'test("row 3", fn)',
      'test.each(rows)("%s", fn)',
      'test.each(rows)("case %s", fn); test.each(rows)("other %s", fn)',
      // eslint-disable-next-line no-template-curly-in-string -- parsed as source, not evaluated here
      'test(`computed ${value}`, fn)',
    ].join('\n'))
    const file = 'spec.js'
    const titles = getUnchangedTestTitles(file, [4], true)
    const rowGuards = {
      1: { prefix: 'row ', start: 1, open: 22 },
      3: { prefix: 'row ', start: 3, open: 3 },
    }
    assert.deepStrictEqual(JSON.parse(JSON.stringify(titles)), { ...rowGuards, changed: ['row 3'] })
    assert.deepStrictEqual(getUnchangedTestTitles(file, [4]), {})
    // Both declarations on line 6 changed, but neither can expand to "row …".
    assert.deepStrictEqual(getUnchangedTestTitles(file, [6], true), { ...rowGuards, 4: 'row 3', changed: [] })
    for (const line of [2, 5, 7]) {
      assert.deepStrictEqual(getUnchangedTestTitles(file, [line], true), {})
    }
  })

  it('excludes resolved duplicate titles only when every matching declaration is unchanged', () => {
    const { getTestDeclaration, getUnchangedTestTitles, isTestImpacted, readFileSync } = lookup([
      'describe("first", () => {',
      '  it("same", fn)',
      '})',
      'it("edited", fn)',
      'describe("second", () => {',
      '  it("same", other)',
      '})',
    ].join('\n'))
    const lines = [4]
    assert.strictEqual(getTestDeclaration('spec.js', 99, 1, 'same'), undefined)
    for (const line of [2, 6]) {
      const location = { line, column: 3 }
      assert.strictEqual(isTestImpacted('spec.js', lines, location, 'same'), false)
      assert.strictEqual(isTestImpacted('spec.js', lines, location, 'edited'), true)
      assert.strictEqual(isTestImpacted('spec.js', [2], location, 'same'), true)
      assert.strictEqual(isTestImpacted('spec.js', [6], location, 'same'), true)
    }
    assert.strictEqual(isTestImpacted('spec.js', lines, { line: 4 }, 'same'), true)
    assert.strictEqual(isTestImpacted('spec.js', lines, undefined, 'same'), true)
    assert.deepStrictEqual(getUnchangedTestTitles('spec.js', lines), { 2: 'same', 6: 'same' })
    assert.deepStrictEqual(getUnchangedTestTitles('spec.js', [6]), { 4: 'edited' })
    sinon.assert.calledOnce(readFileSync)
  })

  it('keeps duplicate literals eligible when a changed computed or expanded title can collide', () => {
    const { getUnchangedTestTitles, isTestImpacted } = lookup([
      'test("row 1", fn)',
      'test("row 1", other)',
      'test(name, fn)',
      'test.each([1])("row %d", fn)',
    ].join('\n'))
    for (const lines of [[3], [4]]) {
      assert.strictEqual(isTestImpacted('spec.js', lines, { line: 1 }, 'row 1'), true)
      assert.deepStrictEqual(getUnchangedTestTitles('spec.js', lines), {})
    }
  })

  it('does not use an unrelated or ambiguous generated position to exclude an impacted test', () => {
    const { isTestImpacted } = lookup([
      'it("unchanged", fn)',
      'it("changed", fn)',
      'it("duplicate", fn)',
      'it("duplicate", other)',
      'it(title, fn)',
    ].join('\n'))
    const lines = [2, 4]
    assert.strictEqual(isTestImpacted('spec.js', lines, { line: 1 }, 'changed'), true)
    assert.strictEqual(isTestImpacted('spec.js', lines, { line: 1 }, 'unknown'), true)
    assert.strictEqual(isTestImpacted('spec.js', lines, { line: 3 }, 'duplicate'), true)
    assert.strictEqual(isTestImpacted('spec.js', lines, { line: 1 }, 'unchanged'), false)
    assert.strictEqual(isTestImpacted('spec.js', [5], { line: 1 }, 'unchanged'), true)
  })

  it('indexes the full declaration once, even with a multiline title, a timeout and reused callbacks', () => {
    const { getTestSourceEnd, readFileSync } = lookup([
      'it(',
      '  "one",',
      '  () => {',
      '    expect("})").toBe("})")',
      '  },',
      '  1000',
      ')',
      'it.skip("two", shared)',
      'test.each([',
      '  [1], [2]',
      '])("case %d", n => {',
      '  check(n)',
      '})',
    ].join('\r\n'))
    assert.strictEqual(getTestSourceEnd('spec.js', 1, 1), 7)
    assert.strictEqual(getTestSourceEnd('spec.js', 8, 4), 8)
    assert.strictEqual(getTestSourceEnd('spec.js', 9, 1), 13)
    assert.strictEqual(getTestSourceEnd('spec.js', 11, 3), 13)
    sinon.assert.calledOnce(readFileSync)
  })

  it('distinguishes a multiline declaration from a trailing Mocha modifier', () => {
    const { getTestSourceEnd } = lookup('it\n  .skip("title", () => {\n    check()\n  })\n  .timeout(1000)')
    assert.strictEqual(getTestSourceEnd('spec.js', 1, 1), 4)
    assert.strictEqual(getTestSourceEnd('spec.js', 2, 4), 4)
  })

  it('reindexes an edited file in the next session', () => {
    const { getTestSourceEnd, clearTestSourceCache, readFileSync } = lookup('test("one", fn)')
    assert.strictEqual(getTestSourceEnd('spec.js', 1), 1)
    readFileSync.returns('test("one", () => {\n  check()\n})')
    clearTestSourceCache()
    assert.strictEqual(getTestSourceEnd('spec.js', 1), 3)
  })

  it('uses columns to distinguish declarations with the same start line and title', () => {
    const first = 'it("🌟", shared); '
    const { getTestSourceEnd } = lookup(`${first}it("🌟", () => {\n  check()\n})`)
    assert.strictEqual(getTestSourceEnd('spec.js', 1, 1), 1)
    assert.strictEqual(getTestSourceEnd('spec.js', 1, first.length + 1), 3)
    assert.strictEqual(getTestSourceEnd('spec.js', 1), undefined)
    assert.strictEqual(getTestSourceEnd('spec.js', 1, first.length), undefined)
    assert.strictEqual(getTestSourceEnd('spec.js', 4), undefined)
  })

  it('uses the original TSX offsets when the optional parser is available', function () {
    try {
      require('oxc-parser')
    } catch {
      // The native parser does not ship on every supported Node version and platform.
      this.skip()
    }
    const { getTestSourceEnd } = lookup('interface Props { n: number }\ntest("tsx", () => {\n  render(<A />)\n})')
    assert.strictEqual(getTestSourceEnd('spec.tsx', 2, 1), 4)
  })

  it('omits the end for missing positions, inaccessible files and invalid syntax', () => {
    const { getTestSourceEnd, readFileSync } = lookup('test("unfinished", () => {')
    assert.strictEqual(getTestSourceEnd('spec.js', 0), undefined)
    assert.strictEqual(getTestSourceEnd(undefined, 1), undefined)
    sinon.assert.notCalled(readFileSync)
    assert.strictEqual(getTestSourceEnd('spec.js', 1), undefined)
    readFileSync.throws(new Error('unavailable'))
    assert.strictEqual(getTestSourceEnd('missing.js', 1), undefined)
    assert.strictEqual(getTestSourceEnd('missing.js', 2), undefined)
    sinon.assert.calledTwice(readFileSync)
  })
})
