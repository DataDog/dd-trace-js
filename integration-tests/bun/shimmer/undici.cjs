'use strict'

const assert = require('node:assert/strict')

const dispatched = globalThis[Symbol.for('dd-trace.test.bun.dispatched')]

// Bun serves its own ws and undici for the bare names, so the tracer does not instrument them as builtins.
assert.ok(dispatched.includes('http'), `Got ${dispatched}`)
assert.ok(!dispatched.includes('ws') && !dispatched.includes('undici'), `Got ${dispatched}`)
/* eslint-disable n/no-extraneous-require, import/no-extraneous-dependencies -- Installed in the sandbox. */
assert.strictEqual(require.resolve('undici'), 'undici')

// A deep require loads the npm package, which the plugin hands to the undici instrumentation.
assert.match(require.resolve('undici/lib/core/request.js'), /node_modules[/\\]undici[/\\]/)
require('undici/lib/core/request.js')
/* eslint-enable n/no-extraneous-require, import/no-extraneous-dependencies */
assert.strictEqual(dispatched.filter(path => path === 'undici/lib/core/request.js').length, 1, `Got ${dispatched}`)

// eslint-disable-next-line no-console
console.log('ok')
