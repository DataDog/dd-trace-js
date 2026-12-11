'use strict'

const logger = require('../automatic-log-submission/logger')

describe('first', () => {
  it('logs while HTTP mocks are active', () => {
    logger.info('first test log')
  })
})
