'use strict'

// Opt in to the experimental Bun ESM/CJS instrumentation and start the tracer: `bun --preload dd-trace/bun`.
require('./register')

module.exports = require('../init')
