'use strict'

const assert = require('node:assert/strict')

const { describe, it } = require('mocha')

const { exceedsUtf8ByteLimit } = require('../src/utf8')

describe('exceedsUtf8ByteLimit', () => {
  it('compares an empty string with the remaining budget', () => {
    assert.strictEqual(exceedsUtf8ByteLimit('', -1), true)
    assert.strictEqual(exceedsUtf8ByteLimit('', 0), false)
  })

  it('checks the byte limit for each UTF-8 width and for lone surrogates', () => {
    for (const [value, bytes] of [['a', 1], ['é', 2], ['漢', 3], ['🙂', 4], ['\uD800', 3], ['a🙂漢é', 10]]) {
      assert.strictEqual(exceedsUtf8ByteLimit(value, bytes - 1), true)
      assert.strictEqual(exceedsUtf8ByteLimit(value, bytes), false)
    }
  })
})
