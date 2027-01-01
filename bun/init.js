'use strict'

// Bundled dependencies already publish their exports. Only builtins need runtime instrumentation.
require('../packages/datadog-instrumentations/src/helpers/bun/runtime').activate()

module.exports = require('../init')
