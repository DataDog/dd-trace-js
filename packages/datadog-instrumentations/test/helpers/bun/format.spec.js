'use strict'

const assert = require('node:assert/strict')

const { after, before, describe, it } = require('mocha')

const { parseModule } = require('../../../../../vendor/dist/meriyah')
const formatPath = require.resolve('../../../src/helpers/bun/format')
const { getFormat } = require('../../../src/helpers/bun/format')

describe('Bun module format detection', () => {
  const hadBun = Object.hasOwn(globalThis, 'Bun')
  const originalBun = globalThis.Bun

  before(() => {
    if (process.versions.bun) return
    // Code coverage runs on Node.js where Bun.Transpiler is unavailable; emulate its scan() contract.
    globalThis.Bun = {
      Transpiler: class FakeTranspiler {
        scan (source) {
          const { body } = parseModule(source, { lexical: true })
          const exports = []
          const imports = []
          for (const statement of body) {
            if (statement.type === 'ImportDeclaration') {
              imports.push({ kind: 'import-statement', path: String(statement.source.value) })
            } else if (statement.type === 'ExportAllDeclaration') {
              imports.push({ kind: 'import-statement', path: String(statement.source.value) })
            } else if (statement.type.startsWith('Export')) {
              exports.push('export')
            }
          }
          return { exports, imports }
        }
      },
    }
  })

  after(() => {
    if (process.versions.bun) return
    if (hadBun) {
      globalThis.Bun = originalBun
    } else {
      delete globalThis.Bun
    }
    delete require.cache[formatPath]
  })

  describe('getFormat', () => {
    it('trusts explicit extensions even when syntax is absent or contradictory', () => {
      assert.equal(getFormat('', 'index.mjs'), 'module')
      assert.equal(getFormat('', 'index.cjs'), 'commonjs')
      assert.equal(getFormat('module.exports = 42', 'index.mjs'), 'module')
      assert.equal(getFormat('export default 42', 'index.cjs'), 'commonjs')
    })

    it('detects CommonJS export assignments', () => {
      assert.equal(getFormat('module.exports = 1', 'index.js'), 'commonjs')
      assert.equal(getFormat('exports.foo = 1', 'index.js'), 'commonjs')
      assert.equal(getFormat('module.exports.foo = 1', 'index.js'), 'commonjs')
      assert.equal(getFormat('const x = module.exports = {}', 'index.js'), 'commonjs')
    })

    it('detects CommonJS with a top-level return, shebang, or sloppy duplicate parameters', () => {
      assert.equal(getFormat('if (globalThis.x) return\nmodule.exports = 1', 'index.js'), 'commonjs')
      assert.equal(getFormat('#!/usr/bin/env node\nmodule.exports = 1', 'index.js'), 'commonjs')
      const sloppy = 'function f(a, a) { return a }\n// import x from "y"\nmodule.exports = f'
      assert.equal(getFormat(sloppy, 'index.js'), 'commonjs')
    })

    it('detects scripts that refer to CommonJS bindings without a top-level export assignment', () => {
      assert.equal(getFormat('Object.defineProperty(exports, "a", { value: 1 })', 'index.js'), 'commonjs')
      assert.equal(
        getFormat(
          '(function (root, factory) { if (typeof module === "object") module.exports = factory() })' +
          '(this, function () {})',
          'index.js'
        ),
        'commonjs'
      )
      assert.equal(getFormat('var exports = module.exports = {}', 'index.js'), 'commonjs')
    })

    it('detects static ESM declarations', () => {
      assert.equal(getFormat('export const a = 1', 'index.js'), 'module')
      assert.equal(getFormat('import x from "y"', 'index.js'), 'module')
    })

    it('ignores CommonJS bindings mentioned in comments and strings of ESM', () => {
      assert.equal(getFormat('// module.exports = 1\nexport default 1', 'index.js'), 'module')
      assert.equal(getFormat('export const s = "exports"', 'index.js'), 'module')
    })

    it('leaves sources without format markers undetected', () => {
      assert.equal(getFormat('console.log(1)', 'index.js'), undefined)
      assert.equal(getFormat('console.log(modules, exported, $module)', 'index.js'), undefined)
      assert.equal(getFormat('// import x from "y"\nconsole.log(1)', 'index.js'), undefined)
      assert.equal(getFormat('const p = import("y")', 'index.js'), undefined)
    })
  })
})
