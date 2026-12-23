'use strict'

const { test } = require('node:test')

let runs = 0

test('known', () => {})
test('new', () => {})
test('new and flaky', () => {
  if (runs++ === 0) throw new Error('flaky')
})
test('new and broken', () => {
  throw new Error('broken')
})
test(`new with a dynamic name ${Date.now()}`, () => {})
