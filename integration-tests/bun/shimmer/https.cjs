'use strict'

const assert = require('node:assert/strict')
// eslint-disable-next-line n/no-unsupported-features/node-builtins -- This fixture runs on Bun.
const { channel } = require('node:diagnostics_channel')
const { once } = require('node:events')
const { readFileSync } = require('node:fs')
const https = require('node:https')
const { join } = require('node:path')

// Exercise the legacy hook with HTTPS requested before HTTP. The startup sweep does the reverse.
require('node:http')

main()

async function main () {
  let starts = 0
  const start = channel('apm:http:server:request:start')
  start.subscribe(({ req }) => {
    if (req.url === '/bun-https') starts++
  })

  const server = https.createServer({
    key: readFileSync(join(__dirname, '../ssl/test.key')),
    cert: readFileSync(join(__dirname, '../ssl/test.crt')),
  }, (_req, res) => res.end('https'))

  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address())
    /** @type {import('node:http').IncomingMessage} */
    const res = await new Promise((resolve, reject) => {
      https.get({ hostname: '127.0.0.1', port, path: '/bun-https', rejectUnauthorized: false }, resolve)
        .once('error', reject)
    })
    assert.strictEqual(res.statusCode, 200)
    res.resume()
    await once(res, 'end')
    assert.strictEqual(starts, 1)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }

  // eslint-disable-next-line no-console
  console.log('ok')
}
