'use strict'

const { afterEach, beforeEach, describe, test } = require('node:test')

describe('before', () => {
  beforeEach(() => {
    throw new Error('beforeEach failed')
  })

  test('each', () => {})
})

describe('after', () => {
  afterEach(() => {
    throw new Error('afterEach failed')
  })

  test('each', () => {})
})
