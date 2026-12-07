'use strict'

const assert = require('node:assert/strict')

const { describe, it } = require('mocha')

const { getFormat } = require('../../../src/helpers/bun/format')

describe('Bun module format detection', () => {
  describe('getFormat', () => {
    it('detects CommonJS export assignments', () => {
      assert.equal(getFormat('module.exports = 1'), 'commonjs')
      assert.equal(getFormat('exports.foo = 1'), 'commonjs')
      assert.equal(getFormat('module.exports.foo = 1'), 'commonjs')
      assert.equal(getFormat('const x = module.exports = {}'), 'commonjs')
    })

    it('detects CommonJS with a top-level return or a shebang', () => {
      assert.equal(getFormat('if (globalThis.x) return\nmodule.exports = 1'), 'commonjs')
      assert.equal(getFormat('#!/usr/bin/env node\nmodule.exports = 1'), 'commonjs')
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

    it('ignores CommonJS bindings mentioned only in comments and strings of ESM', () => {
      assert.equal(getFormat('// module.exports = 1\nexport default 1'), 'module')
      assert.equal(getFormat('export const s = "exports"'), 'module')
    })

    it('leaves mixed-mode sources undetected', () => {
      assert.equal(getFormat('import x from "y"; module.exports = x'), undefined)
      assert.equal(getFormat('export const \\u0061 = 1; Object.defineProperty(exports, "a", {})'), undefined)
    })

    it('leaves ESM with an escaped identifier undetected', () => {
      assert.equal(getFormat('export const \\u0061 = 1'), undefined)
    })

    it('leaves scripts that mention CommonJS bindings only in comments and strings undetected', () => {
      assert.equal(getFormat('// module\nconsole.log("exports")'), undefined)
    })

    it('leaves sources without format markers undetected', () => {
      assert.equal(getFormat('console.log(1)'), undefined)
      assert.equal(getFormat('console.log(modules, exported, $module)'), undefined)
    })
  })
})
