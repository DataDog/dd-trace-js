'use strict'

const { after, describe, it } = require('node:test')
const { setTimeout: sleep } = require('node:timers/promises')

describe('suite', () => {
  after(() => sleep(300))
  it('passes', () => {})
})
