'use strict'

require('./cold-start-child')
globalThis.lambdaColdStartClock.tick(20)
module.exports = { loaded: true }
