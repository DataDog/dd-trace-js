'use strict'

// The shared test setup loads tracer internals before guardrails can reject unsupported runtimes.
const { require: setup, ...config } = require('../.mocharc.js')

module.exports = config
