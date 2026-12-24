'use strict'

const { test } = require('node:test')

process.on('message', () => {})
process.on('disconnect', () => {})

test('listens to messages', () => {})
