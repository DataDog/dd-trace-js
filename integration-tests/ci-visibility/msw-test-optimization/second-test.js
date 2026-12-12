'use strict'

const logger = require('../automatic-log-submission/logger')

describe('second', () => {
  it('logs while HTTP mocks are active', () => {
    logger.info('second test log')
  })
})
