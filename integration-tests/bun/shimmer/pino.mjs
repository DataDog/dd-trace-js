import tracer from 'dd-trace'

import assert from 'node:assert/strict'
import Module from 'node:module'

import { finish } from './helpers.mjs'

const require = Module.createRequire(import.meta.url)
const tracerRequire = Module.createRequire(require.resolve('dd-trace'))
const { channel } = tracerRequire('dc-polyfill')

let hooked = 0
const instrumentationLoad = channel('dd-trace:instrumentation:load')
instrumentationLoad.subscribe(({ name }) => {
  if (name === 'pino') hooked++
})

// pino's entry point is CommonJS, so only the onLoad wrapper connects its hook to this import.
const { default: pino } = await import('pino')
// require-in-the-middle sees the same exports later and must not instrument them again.
assert.strictEqual(require('pino'), pino)
assert.strictEqual(hooked, 1)

const logger = pino()
tracer.trace('bun.shimmer.log', () => logger.info('hello'))
finish()
