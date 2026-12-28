'use strict'

const { after, test } = require('node:test')
const { setTimeout: sleep } = require('node:timers/promises')

after(() => sleep(300))

test('passes', () => {})
