'use strict'

const { test } = require('node:test')

test('logs to the console', () => {
  // eslint-disable-next-line no-console
  console.warn('node:test console warning: %s', 'details')
})
