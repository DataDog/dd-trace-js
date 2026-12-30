import tracer from 'dd-trace'

import assert from 'node:assert/strict'
import Module from 'node:module'

import pino, { pino as namedPino } from 'pino'

import { finish } from './helpers.mjs'

const require = Module.createRequire(import.meta.url)

// Both static default and named imports must receive the instrumented CommonJS exports.
assert.strictEqual(require('pino'), pino)
assert.strictEqual(namedPino, pino)

const defaultLogger = pino()
const namedLogger = namedPino()
tracer.trace('bun.shimmer.log', () => {
  defaultLogger.info('hello-default')
  namedLogger.info('hello-named')
})
finish()
