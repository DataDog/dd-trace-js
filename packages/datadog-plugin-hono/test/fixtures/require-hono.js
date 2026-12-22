'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const { pathToFileURL } = require('node:url')

require('../../../dd-trace').init({ startupLogs: false })

const fixture = require(`../../../../versions/hono@${process.argv[2]}`)
const { Hono, Context } = { ...fixture.get() }
const { serve } = require('../../../../versions/@hono/node-server@1.15.0').get()

async function main () {
  const { Hono: NativeHono } = await import(pathToFileURL(fixture.getPath()).href)
  class SubApp extends Hono {}
  const app = new SubApp()
  assert.strictEqual(Hono.prototype, NativeHono.prototype)
  assert.ok(app instanceof NativeHono)
  assert.ok(app instanceof SubApp)
  assert.ok(new NativeHono() instanceof Hono)
  assert.throws(() => Hono(), TypeError)

  app.get('/users/:id', context => context.text(`${context instanceof Context}:${context.req.param('id')}`))
  const server = serve({ port: 0, fetch: app.fetch })
  try {
    await once(server, 'listening')
    const response = await fetch(`http://127.0.0.1:${server.address().port}/users/42`)
    assert.strictEqual(response.status, 200)
    assert.strictEqual(await response.text(), 'true:42')
  } finally {
    server.close()
  }
}

main().catch(error => {
  process.stderr.write(`${error.stack}\n`)
  process.exitCode = 1
})
