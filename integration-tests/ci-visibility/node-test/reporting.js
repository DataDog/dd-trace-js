'use strict'

const assert = require('node:assert/strict')
const { beforeEach, describe, it, test } = require('node:test')

test('passes', () => {})
test('fails', () => {
  assert.equal(1, 2)
})
test('is skipped', { skip: true }, () => {})
test('is todo', { todo: true }, () => {
  throw new Error('not done yet')
})
test('uses a callback', (t, done) => {
  setImmediate(done)
})
test('parent', async (t) => {
  await t.test('child', () => {})
})
describe('suite', { concurrency: true }, () => {
  it('first', () => new Promise(resolve => setTimeout(resolve, 20)))
  it('second', () => new Promise(resolve => setTimeout(resolve, 10)))
})
describe('broken hook', () => {
  beforeEach(() => {
    throw new Error('hook failed')
  })
  it('does not run', () => {})
})
