import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const dc = require('dc-polyfill')
const { getTraceTree } = require('../../../src/lambda/cold-start')

const start = dc.channel('dd-trace:moduleLoadStart')
const reported = []
const onStart = ({ filename, module }) => { if (module !== undefined) reported.push(filename) }
start.subscribe(onStart)
// IITM wraps the instrumented built-in and reports the evaluated namespace without a load end.
await import('node:dns')
start.unsubscribe(onStart)
assert.deepStrictEqual(reported, ['node:dns'])

require('./cold-start-after-import')
assert.match(getTraceTree().at(-1).filename, /cold-start-after-import\.js$/)
assert.deepStrictEqual(globalThis[Symbol.for('dd-trace')].lambda.coldStart.stack, [])
