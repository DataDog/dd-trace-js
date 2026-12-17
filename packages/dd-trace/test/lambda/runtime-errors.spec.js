'use strict'

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { ImpendingTimeout } = require('../../src/lambda/runtime/errors')

describe('lambda runtime errors', () => {
  it('should restore Error.stackTraceLimit after construction', () => {
    const { stackTraceLimit } = Error

    const error = new ImpendingTimeout('boom')

    assert.strictEqual(error.message, 'boom')
    assert.strictEqual(Error.stackTraceLimit, stackTraceLimit)
  })

  it('should restore Error.stackTraceLimit when construction throws', () => {
    const { stackTraceLimit } = Error

    assert.throws(() => new ImpendingTimeout(Symbol('boom')), TypeError)
    assert.strictEqual(Error.stackTraceLimit, stackTraceLimit)
  })
})
