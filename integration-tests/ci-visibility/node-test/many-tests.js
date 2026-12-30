'use strict'

const { test } = require('node:test')

for (let i = 0; i < 3000; i++) {
  test(`test ${i} ${'x'.repeat(300)}`, () => {})
}
setInterval(() => {}, 1000)
