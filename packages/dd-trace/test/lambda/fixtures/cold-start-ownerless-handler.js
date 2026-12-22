'use strict'

const { promisify } = require('node:util')
const lookup = promisify(require('node:dns').lookup)
const tracer = require('../../../../..')

exports.handler = async event => tracer.trace('customer', async () => {
  await lookup('localhost', { family: 4 })
  for (let i = 0; i < 1000; i++) require('node:fs')
  if (event.fail) throw new Error('customer failure')
  return 42
})
