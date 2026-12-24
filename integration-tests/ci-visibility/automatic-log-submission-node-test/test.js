'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')

const logger = require('../automatic-log-submission/logger')
const sum = require('../automatic-log-submission/sum')

test('should return true', () => {
  logger.info('Hello simple log!')

  assert.equal(sum(1, 2), 3)
})
