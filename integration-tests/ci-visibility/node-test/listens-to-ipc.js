'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')

process.on('message', () => {})
process.on('disconnect', () => {})

test('listens to messages', () => {
  // The processes that a test starts are not workers.
  assert.deepEqual(Object.keys(process.env).filter(name => /DD_.*NODE_TEST_WORKER/.test(name)), [])
})
