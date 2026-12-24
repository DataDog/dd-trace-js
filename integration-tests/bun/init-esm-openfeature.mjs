import assert from 'node:assert/strict'

import tracer from 'dd-trace/init.js'

const descriptor = Reflect.getOwnPropertyDescriptor(tracer, 'openfeature')
assert.strictEqual(typeof descriptor.get, 'function')
assert.strictEqual(tracer.openfeature.metadata.name, 'datadog-node-server')
assert.ok(Object.keys(tracer).includes('openfeature'))

// eslint-disable-next-line no-console
console.log('ok')
process.exit()
