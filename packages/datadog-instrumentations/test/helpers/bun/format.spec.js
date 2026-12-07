'use strict'

const assert = require('node:assert/strict')

const { before, describe, it } = require('mocha')

const { getFormat } = require('../../../src/helpers/bun/format')

describe('Bun module format detection', () => {
  before(function () {
    if (!process.versions.bun) this.skip()
  })

  describe('getFormat', () => {
    it('detects CommonJS export assignments', () => {
      assert.equal(getFormat('module.exports = 1'), 'commonjs')
      assert.equal(getFormat('exports.foo = 1'), 'commonjs')
      assert.equal(getFormat('module.exports.foo = 1'), 'commonjs')
      assert.equal(getFormat('const x = module.exports = {}'), 'commonjs')
    })

    it('detects CommonJS with a top-level return, shebang, or sloppy duplicate parameters', () => {
      assert.equal(getFormat('if (globalThis.x) return\nmodule.exports = 1'), 'commonjs')
      assert.equal(getFormat('#!/usr/bin/env node\nmodule.exports = 1'), 'commonjs')
      assert.equal(getFormat('function f(a, a) { return a }\n// import x from "y"\nmodule.exports = f'), 'commonjs')
    })

    it('detects scripts that refer to CommonJS bindings without a top-level export assignment', () => {
      assert.equal(getFormat('Object.defineProperty(exports, "a", { value: 1 })'), 'commonjs')
      assert.equal(
        getFormat(
          '(function (root, factory) { if (typeof module === "object") module.exports = factory() })' +
          '(this, function () {})'
        ),
        'commonjs'
      )
      assert.equal(getFormat('var exports = module.exports = {}'), 'commonjs')
    })

    it('detects static ESM declarations', () => {
      assert.equal(getFormat('export const a = 1'), 'module')
      assert.equal(getFormat('import x from "y"'), 'module')
    })

    it('ignores CommonJS bindings mentioned in comments and strings of ESM', () => {
      assert.equal(getFormat('// module.exports = 1\nexport default 1'), 'module')
      assert.equal(getFormat('export const s = "exports"'), 'module')
    })

    it('leaves sources without format markers undetected', () => {
      assert.equal(getFormat('console.log(1)'), undefined)
      assert.equal(getFormat('console.log(modules, exported, $module)'), undefined)
      assert.equal(getFormat('// import x from "y"\nconsole.log(1)'), undefined)
      assert.equal(getFormat('const p = import("y")'), undefined)
    })
  })
})
