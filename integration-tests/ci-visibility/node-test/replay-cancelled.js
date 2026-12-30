'use strict'

const { describe, it, test } = require('node:test')

const { fail } = require('./lib/sum')

// It is cancelled while Failed Test Replay prepares its retry.
describe('cancelled', { timeout: 20 }, () => {
  it('fails', () => new Promise((resolve, reject) => {
    setTimeout(() => {
      try {
        fail(0)
      } catch (error) {
        reject(error)
      }
    }, 15)
  }))
})

let runs = 0
test('afterwards', () => {
  if (runs++ < 2) fail(runs)
})
