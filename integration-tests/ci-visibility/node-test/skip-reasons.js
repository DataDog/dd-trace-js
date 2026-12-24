'use strict'

const { test } = require('node:test')

test('skipped with a reason', { skip: 'platform unavailable' }, () => {})
test('skipped without a reason', { skip: true }, () => {})
test('skips itself', t => t.skip('nothing to do'))
test('passes', () => {})
