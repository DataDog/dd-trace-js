'use strict'

const assert = require('node:assert/strict')

/* eslint-disable n/no-missing-require -- Installed in the sandbox. */
const { serve } = require('@hono/node-server')
const { Hono } = require('hono')

// The CommonJS build loads through require-in-the-middle and the onLoad wrapper.
assert.match(require.resolve('hono').replaceAll('\\', '/'), /\/dist\/cjs\/index\.js$/)
/* eslint-enable n/no-missing-require */

main()

async function main () {
  const { finish, request } = await import('./helpers.mjs')
  const app = new Hono()
  app.use((_context, next) => next())
  app.get('/hono', context => context.text('hono'))

  assert.strictEqual(await request(serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch }), '/hono'), 'hono')
  finish()
}
