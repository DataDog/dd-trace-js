import { test } from 'node:test'

import { sum } from './lib/sum.js'

test('adds in esm', () => {
  sum(1, 2)
})
