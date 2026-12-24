'use strict'

const { test } = require('node:test')

test('disables stack traces', () => {
  Error.stackTraceLimit = 0
})
