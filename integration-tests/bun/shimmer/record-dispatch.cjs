'use strict'

const Module = require('node:module')

// Preloaded before dd-trace/init, so it sees what the tracer instruments at startup.
// eslint-disable-next-line n/no-missing-require -- Installed in the sandbox.
const tracerRequire = Module.createRequire(require.resolve('dd-trace'))
const { channel } = tracerRequire('dc-polyfill')

/** @type {string[]} */
const dispatched = []
globalThis[Symbol.for('dd-trace.test.bun.dispatched')] = dispatched
const bundlerLoad = channel('dd-trace:bundler:load')
bundlerLoad.subscribe(({ path }) => dispatched.push(path))
// Keep the channel alive for the whole run.
globalThis[Symbol.for('dd-trace.test.bun.channel')] = bundlerLoad
