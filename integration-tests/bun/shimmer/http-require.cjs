'use strict'

const assert = require('node:assert/strict')
// An unprefixed require of a builtin never reaches a Bun plugin.
const { createServer } = require('http')

main()

async function main () {
  const { finish, request } = await import('./helpers.mjs')
  const server = createServer((_req, res) => res.end('http')).listen(0, '127.0.0.1')
  assert.strictEqual(await request(server, '/http'), 'http')
  finish()
}
