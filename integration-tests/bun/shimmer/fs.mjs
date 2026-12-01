import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import fs, { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const tracerPreloaded = process.env.TRACER_PRELOADED === 'true'
if (!tracerPreloaded) {
  const { default: tracer } = await import('dd-trace')
  tracer.init()
}

let starts = 0
const start = channel('apm:fs:operation:start')
start.subscribe(() => starts++)

const filename = fileURLToPath(import.meta.url)
const contents = readFileSync(filename, 'utf8')
assert.strictEqual(starts, tracerPreloaded ? 1 : 0)
assert.strictEqual(fs.readFileSync(filename, 'utf8'), contents)
assert.strictEqual(starts, tracerPreloaded ? 2 : 1)

// eslint-disable-next-line no-console
console.log('ok')
