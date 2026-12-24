'use strict'

const { test } = require('node:test')

let attempts = 0

test('last attempt times out', { timeout: 200 }, async () => {
  if (++attempts === 3) await new Promise(resolve => setTimeout(resolve, 1000))
})
