'use strict'

// Opt in to the experimental Bun ESM/CJS instrumentation without starting the tracer:
// `bun --preload dd-trace/bun/register`, then `require('dd-trace').init()` in the application.
require('../packages/datadog-instrumentations/src/helpers/bun').register()
