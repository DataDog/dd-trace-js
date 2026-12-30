'use strict'

const assert = require('node:assert/strict')
const { describe, it } = require('node:test')

let running = 0

async function runAlone () {
  running++
  try {
    assert.equal(running, 1)
    await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(running, 1)
  } finally {
    running--
  }
}

for (const name of ['first', 'second']) {
  describe(name, { concurrency: 1 }, () => {
    it('one', runAlone)
    it('two', runAlone)
    it('three', runAlone)
  })
}
