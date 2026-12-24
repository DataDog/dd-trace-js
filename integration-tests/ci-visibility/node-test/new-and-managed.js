'use strict'

const { test } = require('node:test')

test('known', () => {})
test('new', () => {})
test('new and disabled', () => {})
test('new and quarantined', () => {
  throw new Error('nothing hides it')
})
test('new and attempted to fix', () => {})
