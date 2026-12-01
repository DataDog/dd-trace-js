'use strict'

const assert = require('node:assert/strict')

const { describe, it } = require('mocha')

const { getFormat, isCommonJsScript } = require('../../../src/helpers/bun/format')

describe('Bun module format detection', () => {
  describe('getFormat', () => {
    it('detects top-level CommonJS export assignments', () => {
      assert.equal(getFormat('module.exports = 1'), 'commonjs')
      assert.equal(getFormat('exports.foo = 1'), 'commonjs')
      assert.equal(getFormat('module.exports.foo = 1'), 'commonjs')
      assert.equal(getFormat('const x = module.exports = {}'), 'commonjs')
    })

    it('detects CommonJS with a top-level return or a shebang', () => {
      assert.equal(getFormat('if (globalThis.x) return\nmodule.exports = 1'), 'commonjs')
      assert.equal(getFormat('#!/usr/bin/env node\nmodule.exports = 1'), 'commonjs')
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
    })

    it('leaves ESM with an escaped identifier undetected', () => {
      assert.equal(getFormat('export const \\u0061 = 1'), undefined)
    })

    it('leaves sources without format markers undetected', () => {
      assert.equal(getFormat('console.log(1)'), undefined)
    })

    it('does not count assignments to local or nested bindings', () => {
      assert.equal(getFormat('const module = {}; module.exports = 1'), undefined)
      assert.equal(getFormat('function f () { module.exports = 1 }'), undefined)
      assert.equal(getFormat('module["exports"] = 1'), undefined)
    })
  })

  describe('isCommonJsScript', () => {
    it('accepts scripts that refer to CommonJS bindings without an export assignment', () => {
      assert.equal(isCommonJsScript('Object.defineProperty(exports, "a", { value: 1 })'), true)
      assert.equal(
        isCommonJsScript(
          '(function (root, factory) { if (typeof module === "object") module.exports = factory() })' +
          '(this, function () {})'
        ),
        true
      )
    })

    it('rejects sources with ESM syntax', () => {
      assert.equal(isCommonJsScript('import x from "y"; module.exports = x'), false)
    })

    it('rejects scripts that mention CommonJS bindings only in comments and strings', () => {
      assert.equal(isCommonJsScript('// module\nconsole.log("exports")'), false)
    })

    it('rejects scripts without CommonJS bindings', () => {
      assert.equal(isCommonJsScript('console.log(1)'), false)
    })
  })
})
