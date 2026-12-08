'use strict'

const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')

const { describe, it } = require('mocha')
const ts = require('typescript')

/**
 * @param {string} filename
 */
function collectDeclarationPaths (filename) {
  const source = readFileSync(join(__dirname, '../../..', filename), 'utf8')
  const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest)
  const paths = new Set()

  /**
   * @param {import('typescript').Node} node
   * @param {string} prefix
   */
  function visit (node, prefix) {
    if ((ts.isDeclarationStatement(node) && !ts.isImportEqualsDeclaration(node)) ||
        ts.isTypeElement(node) || ts.isClassElement(node) || ts.isVariableDeclaration(node) || ts.isEnumMember(node)) {
      const name = node.name
      if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name))) {
        prefix = prefix ? `${prefix}.${name.text}` : name.text
        paths.add(prefix)
      }
    }

    ts.forEachChild(node, child => visit(child, prefix))
  }

  visit(ast, '')
  return paths
}

describe('v5 type declarations', () => {
  it('includes the declarations from index.d.ts in index.d.v5.ts', () => {
    const master = collectDeclarationPaths('index.d.ts')
    const v5 = collectDeclarationPaths('index.d.v5.ts')

    assert.deepStrictEqual([...master].filter(name => !v5.has(name)), [])
  })
})
