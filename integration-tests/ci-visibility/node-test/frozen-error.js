'use strict'

const { test } = require('node:test')

test('makes the stack trace limit read-only', () => {
  Object.defineProperty(Error, 'stackTraceLimit', { value: 10, writable: false })
})
